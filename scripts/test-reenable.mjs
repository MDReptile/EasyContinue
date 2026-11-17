#!/usr/bin/env node
/**
 * Repro: run out of retries, then re-enable and restart, checking the counter resets.
 *
 *   node scripts/test-reenable.mjs
 *   E2E_MODEL=openrouter/minimax/minimax-m3.1-flash node scripts/test-reenable.mjs
 */
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync, readFileSync, copyFileSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"

import { messageEntry } from "../src/shared.js"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const profile = join(packageRoot, ".test-profile", "reenable")
const configHome = join(profile, "config")
const configDir = join(configHome, "opencode")
const port = Number(process.env.E2E_PORT || 4099)
const model = process.env.E2E_MODEL || "openrouter/minimax/minimax-m3.1-flash"
const base = `http://127.0.0.1:${port}`
const configFile = join(configDir, "easycontinue.json")

function log(message) {
  console.log(`[repro] ${message}`)
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8")
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

function stop(child) {
  if (!child) return
  try {
    child.kill()
  } catch {}
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    spawnSync("taskkill", ["/IM", "opencode.exe", "/F"], { stdio: "ignore" })
  }
}

async function waitForServer(timeoutMs = 180000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const response = await fetch(`${base}/api/health`)
      if (response.ok) return true
    } catch {}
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

async function waitForContinues(sessionID, wanted, target, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let messages = []
  while (Date.now() < deadline) {
    messages = await getMessages(sessionID)
    if (countContinues(messages, wanted) >= target) return messages
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return messages
}

// The session inherits the profile's default model, so prompts only carry text.
async function sendPrompt(sessionID, text) {
  const response = await fetch(`${base}/api/session/${sessionID}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: { text } }),
  })
  if (!response.ok) {
    throw new Error(`prompt failed: ${response.status} ${await response.text()}`)
  }
}

async function startServer() {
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
  child.stdout.on("data", (chunk) => (output += chunk))
  child.stderr.on("data", (chunk) => (output += chunk))
  if (!(await waitForServer())) {
    stop(child)
    throw new Error(`server did not start\n${output}`)
  }
  return { child, getOutput: () => output }
}

async function newSession() {
  const response = await fetch(`${base}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  const json = await response.json()
  return json?.data ?? json
}

const wanted = "just say ok"

async function main() {
  log(`model=${model}`)
  rmSync(profile, { recursive: true, force: true })
  mkdirSync(configDir, { recursive: true })

  writeJson(join(configDir, "opencode.json"), {
    $schema: "https://opencode.ai/config.json",
    model,
    plugin: ["opencode-auto-continue"],
  })
  writeJson(configFile, {
    enabled: true,
    message: wanted,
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
  if (install.status !== 0) throw new Error(`installer exited ${install.status}\n${install.stdout}\n${install.stderr}`)
  log("installed")

  // The isolated XDG_DATA_HOME hides the real provider credentials; copy them in so
  // providers like openrouter work in the test profile. Removed again on exit.
  const realAuth = join(homedir(), ".local", "share", "opencode", "auth.json")
  const authDest = join(profile, "data", "opencode", "auth.json")
  if (existsSync(realAuth)) {
    mkdirSync(dirname(authDest), { recursive: true })
    copyFileSync(realAuth, authDest)
    log("copied provider auth.json into the test profile")
  } else {
    log("WARNING: no auth.json found; openrouter will not be authenticated")
  }
  const cleanupAuth = () => rmSync(authDest, { force: true })

  let server = await startServer()
  log("server up (run 1)")

  let session = await newSession()
  try {
    await sendPrompt(session.id, "Reply with exactly: OK")
  } catch (error) {
    log(`prompt error: ${String(error)}`)
    log(`server output:\n${server.getOutput()}`)
    stop(server.child)
    process.exit(1)
  }
  log(`session ${session.id}, prompt sent`)

  // Phase 1: let it run out of retries (max_consecutive=2).
  let messages = await waitForContinues(session.id, wanted, 2, 120000)
  let count = countContinues(messages, wanted)
  log(`phase 1: ${count}/2 continuations (expect 2)`)
  if (count !== 2) {
    log(`FAIL: plugin never reached max_consecutive. messages=${JSON.stringify(messages.map((m) => messageEntry(m) ?? {}))}`)
    stop(server.child)
    process.exit(1)
  }

  await new Promise((resolve) => setTimeout(resolve, 10000))
  messages = await getMessages(session.id)
  count = countContinues(messages, wanted)
  log(`phase 1 settle: ${count} continuations (expect still 2)`)

  // Phase 2: toggle off, then on. Then send a real prompt to trigger a fresh burst.
  writeJson(configFile, { ...readJson(configFile), enabled: false })
  log("disabled")
  await new Promise((resolve) => setTimeout(resolve, 2000))
  writeJson(configFile, { ...readJson(configFile), enabled: true, reset_nonce: Date.now() })
  log("re-enabled")

  await sendPrompt(session.id, "Reply with exactly: OK")
  log("sent a real prompt after re-enable")

  const before = count
  messages = await waitForContinues(session.id, wanted, before + 1, 90000)
  count = countContinues(messages, wanted)
  log(`phase 2: ${count} continuations after re-enable (expect > ${before})`)
  if (count <= before) {
    log(`FAIL: re-enable did NOT reset the counter`)
    stop(server.child)
    process.exit(1)
  }

  // Phase 3: restart the server, then prompt again and expect a fresh burst.
  stop(server.child)
  log("server stopped (restart)")
  await new Promise((resolve) => setTimeout(resolve, 3000))

  server = await startServer()
  log("server up (run 2)")

  const beforeRestart = count
  await sendPrompt(session.id, "Reply with exactly: OK")
  log("sent a real prompt after restart")

  messages = await waitForContinues(session.id, wanted, beforeRestart + 1, 90000)
  count = countContinues(messages, wanted)
  log(`phase 3: ${count} continuations after restart (expect > ${beforeRestart})`)
  if (count <= beforeRestart) {
    log(`FAIL: restart did NOT reset the counter`)
    stop(server.child)
    process.exit(1)
  }

  stop(server.child)
  cleanupAuth()
  log("PASS: counter resets on re-enable and on restart")
}

main().catch((error) => {
  console.error(`[repro] FAIL ${String(error?.stack || error)}`)
  process.exit(1)
})
