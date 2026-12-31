#!/usr/bin/env node
/**
 * EasyContinue - end-to-end test against a real opencode server.
 *
 *   node scripts/test-e2e.mjs
 *
 * Creates an isolated profile under `.test-profile/e2e` (removed on exit), copies the provider
 * block for the chosen model from your real global config if present, runs the real installer,
 * starts `opencode serve`, sends a prompt, and asserts that the plugin injected exactly
 * max_consecutive continuations. Authentication uses the password `serve` prints on startup.
 *
 * Requires `opencode` on PATH and access to the model. Override the defaults with
 * E2E_MODEL, E2E_PORT or E2E_PROFILE.
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { messageEntry } from "../src/shared.js"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const profile = process.env.E2E_PROFILE || join(packageRoot, ".test-profile", "e2e")
const configHome = join(profile, "config")
const configDir = join(configHome, "opencode")
const port = Number(process.env.E2E_PORT || 4098)
// Default to opencode's free model (no login needed). Point E2E_MODEL at any other model
// (including a self-hosted/local one) to override.
const model = process.env.E2E_MODEL || "opencode/deepseek-v4.1-flash-free"
const base = `http://127.0.0.1:${port}`

// The profile can contain a copied provider block (including credentials), so always remove it.
process.on("exit", () => rmSync(profile, { recursive: true, force: true }))

function log(message) {
  console.log(`[e2e] ${message}`)
}

function fail(message) {
  console.error(`[e2e] FAIL ${message}`)
  process.exitCode = 1
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8")
}

/**
 * Copy the provider block for the chosen model out of the developer's real global config
 * into the isolated profile, so self-hosted/local providers work without login and no
 * secrets get committed to the repo. Returns undefined when the model needs no custom
 * provider (e.g. built-in providers with their own auth).
 */
function providerBlockFor(modelID) {
  const [providerID] = modelID.split("/")
  if (!providerID) return undefined
  const realConfig = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json")
  if (!existsSync(realConfig)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(realConfig, "utf8"))
    return parsed?.provider?.[providerID]
  } catch {
    return undefined
  }
}

function stop(child) {
  if (!child) return
  if (process.platform === "win32") {
    // Kill the spawned process tree FIRST (taskkill /T reaches the real opencode.exe under the
    // cmd.exe shim). Calling child.kill() first kills only the shim and orphans the server.
    // Never `taskkill /IM opencode.exe /F` - that kills every opencode on the machine.
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
  }
  try {
    child.kill()
  } catch {
    // Best effort; the tree kill above already handled Windows.
  }
}

// opencode 2.3.0 `serve` secures the API by default and prints the generated password on
// startup ("server password <token>"). Capture it from the child output and authenticate as
// HTTP Basic `opencode:<token>` on every request. Note: 2.3.0 has no /api/health route -
// wrong credentials give 401 on any /api path, correct ones 404 - so use /api/info instead.
let serverPassword = null
function authHeaders(extra = {}) {
  if (!serverPassword) return extra
  const token = Buffer.from(`opencode:${serverPassword}`).toString("base64")
  return { ...extra, authorization: `Basic ${token}` }
}

function harvestPassword(chunk) {
  const match = /server password (\S+)/.exec(chunk)
  if (match) serverPassword = match[1]
}

async function waitForServer(timeoutMs = 120000) {
  const end = Date.now() + timeoutMs
  let lastStatus = 0
  while (Date.now() < end) {
    try {
      const response = await fetch(`${base}/api/info`, { headers: authHeaders() })
      lastStatus = response.status
      if (response.ok) return true
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  console.log(`[e2e] last health status: ${lastStatus}${serverPassword ? "" : " (never saw the server password line)"}`)
  return false
}

/** 2.x `/session/{id}/context` returns the active transcript (after the last compaction). */
async function getMessages(sessionID) {
  const response = await fetch(`${base}/api/session/${sessionID}/context`, { headers: authHeaders() })
  const json = await response.json()
  return Array.isArray(json) ? json : (json?.data ?? [])
}

function countContinues(messages, wanted) {
  let count = 0
  for (const item of messages) {
    const entry = messageEntry(item)
    if (entry?.role === "user" && entry.text === wanted) count++
  }
  return count
}

function preview(messages) {
  return JSON.stringify(messages.map((item) => messageEntry(item) ?? {}))
}

async function main() {
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(configDir, { recursive: true })

  // Seed the profile with the test model (plus its provider block from the real global
  // config, for self-hosted providers) and the legacy plugin, then let the real installer
  // replace the legacy entry and register both halves.
  const provider = providerBlockFor(model)
  writeJson(join(configDir, "opencode.json"), {
    $schema: "https://opencode.ai/config.json",
    model,
    ...(provider ? { provider: { [model.split("/")[0]]: provider } } : {}),
    plugin: ["opencode-auto-continue"],
  })
  writeJson(join(configDir, "easycontinue.json"), {
    enabled: true,
    message: "just say ok",
    cooldown_ms: 0,
    backoff_multiplier: 1,
    max_consecutive: 2,
    skip_subagents: true,
    agents: null,
    log: true,
  })

  const install = spawnSync(process.execPath, [join(packageRoot, "scripts", "install.mjs")], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    encoding: "utf8",
  })
  if (install.status !== 0) {
    fail(`installer exited ${install.status}\n${install.stdout}\n${install.stderr}`)
    return
  }
  log("installed plugin into isolated profile")

  const child = spawn("opencode", ["serve", "--port", String(port), "--print-logs", "--log-level", "info"], {
    cwd: packageRoot,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: join(profile, "data"),
      XDG_STATE_HOME: join(profile, "state"),
      XDG_CACHE_HOME: join(profile, "cache"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  })
  let output = ""
  child.stdout.on("data", (chunk) => {
    output += chunk
    harvestPassword(chunk)
  })
  child.stderr.on("data", (chunk) => {
    output += chunk
    harvestPassword(chunk)
  })

  try {
    if (!(await waitForServer())) {
      fail(`server did not start\n${output}`)
      return
    }
    log("server is up")

    const sessionResponse = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: "{}",
    })
    const sessionJson = await sessionResponse.json()
    const session = sessionJson?.data ?? sessionJson
    log(`session ${session.id}`)

    // The session inherits the profile's default model, so the prompt only carries text.
    // 2.3.0 REST body is FLAT: { text } (OpenAPI: required ["text"], additionalProperties false).
    const promptResponse = await fetch(`${base}/api/session/${session.id}/prompt`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ text: "Reply with exactly: OK" }),
    })
    if (!promptResponse.ok) {
      fail(`prompt failed: ${promptResponse.status} ${await promptResponse.text()}`)
      return
    }
    log("prompt sent")

    const wanted = "just say ok"
    const deadline = Date.now() + 90000
    let messages = []
    while (Date.now() < deadline) {
      messages = await getMessages(session.id)
      if (countContinues(messages, wanted) >= 2) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }

    const continues = countContinues(messages, wanted)
    if (continues !== 2) {
      fail(`expected exactly 2 continuations, got ${continues}; messages=${preview(messages)}`)
      return
    }

    // Give the plugin a chance to (incorrectly) send a third continuation.
    await new Promise((resolve) => setTimeout(resolve, 10000))
    const settled = await getMessages(session.id)
    const settledContinues = countContinues(settled, wanted)
    if (settledContinues === 2) {
      log("PASS: plugin stopped at max_consecutive=2 (no third continuation)")
    } else {
      fail(`expected 2 continuations after settling, got ${settledContinues}`)
    }
  } finally {
    stop(child)
    log("stopped server")
  }
}

main().catch((error) => {
  fail(String(error?.stack || error))
})
