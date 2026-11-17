#!/usr/bin/env node
/**
 * EasyContinue - end-to-end test against a real opencode server.
 *
 *   node scripts/test-e2e.mjs
 *
 * Creates an isolated profile under `.test-profile/e2e`, seeds it with a free model,
 * runs the real installer, starts `opencode serve`, sends a prompt, and asserts that
 * the plugin injected at least one continuation.
 *
 * Requires `opencode` on PATH and network access to the free model. Override the
 * defaults with E2E_MODEL, E2E_PORT or E2E_PROFILE.
 */
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { messageEntry } from "../src/shared.js"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const profile = process.env.E2E_PROFILE || join(packageRoot, ".test-profile", "e2e")
const configHome = join(profile, "config")
const configDir = join(configHome, "opencode")
const port = Number(process.env.E2E_PORT || 4098)
const model = process.env.E2E_MODEL || "opencode/deepseek-v4.1-flash-free"
const base = `http://127.0.0.1:${port}`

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

function stop(child) {
  if (!child) return
  try {
    child.kill()
  } catch {
    // Best effort; taskkill below handles the Windows process tree.
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    // `opencode serve` can outlive the cmd.exe shim, so make sure it is gone.
    spawnSync("taskkill", ["/IM", "opencode.exe", "/F"], { stdio: "ignore" })
  }
}

async function waitForServer(timeoutMs = 180000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const response = await fetch(`${base}/api/health`)
      if (response.ok) return true
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

/** 2.x `/session/{id}/context` returns the active transcript (after the last compaction). */
async function getMessages(sessionID) {
  const response = await fetch(`${base}/api/session/${sessionID}/context`)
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

  // Seed the profile with the free model and the legacy plugin, then let the real
  // installer replace the legacy entry and register both halves.
  writeJson(join(configDir, "opencode.json"), {
    $schema: "https://opencode.ai/config.json",
    model,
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

  const child = spawn("opencode", ["serve", "--port", String(port), "--print-logs", "--log-level", "INFO"], {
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
  })
  child.stderr.on("data", (chunk) => {
    output += chunk
  })

  try {
    if (!(await waitForServer())) {
      fail(`server did not start\n${output}`)
      return
    }
    log("server is up")

    const sessionResponse = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    const sessionJson = await sessionResponse.json()
    const session = sessionJson?.data ?? sessionJson
    log(`session ${session.id}`)

    // The session inherits the profile's default model, so the prompt only carries text.
    const promptResponse = await fetch(`${base}/api/session/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: { text: "Reply with exactly: OK" } }),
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
