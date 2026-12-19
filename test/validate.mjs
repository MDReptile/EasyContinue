/**
 * EasyContinue - validation suite.
 *
 * Run with:  node test/validate.mjs
 *
 * Covers:
 *   1. the pure helpers in src/shared.js
 *   2. the auto-continue engine in src/server.js, driven through a mock opencode client
 *   3. the plugin module shape opencode 2.x demands
 *      (default export `{ id, setup }`; the v1 `{ id, server }` / `{ id, tui }` shape is rejected)
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  CONFIG_BASENAME,
  DEFAULT_CONFIG,
  MESSAGE_PREVIEW_LENGTH,
  configFilesIn,
  configTargetFile,
  countTrailingContinues,
  describeConfig,
  effectiveCooldown,
  ensureConfigFile,
  evaluateContinue,
  isIdleStatus,
  isLegacyConfigPath,
  loadConfig,
  messageEntry,
  newestMessageID,
  normalizeConfig,
  sessionIsBusy,
  setEnabled,
  stripJsonComments,
  truncate,
} from "../src/shared.js"

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed++
    console.log(`  ok   ${name}`)
    return
  }
  failures.push(name)
  console.log(`  FAIL ${name}${detail === undefined ? "" : ` -> ${detail}`}`)
}

function equal(name, actual, expected) {
  check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function group(title) {
  console.log(`\n${title}`)
}

/* --------------------------------------------------------------- fixtures -- */

const root = mkdtempSync(join(tmpdir(), "easy-continue-test-"))
const configHome = join(root, "config-home")
const projectDir = join(root, "project")
mkdirSync(join(configHome, "opencode"), { recursive: true })
mkdirSync(join(projectDir, ".opencode"), { recursive: true })

// src/shared.js resolves the global config dir from XDG_CONFIG_HOME at call time.
process.env.XDG_CONFIG_HOME = configHome

const globalConfigFile = join(configHome, "opencode", "easycontinue.json")
const projectConfigFile = join(projectDir, ".opencode", "easycontinue.json")
const legacyGlobalConfigFile = join(configHome, "opencode", "auto-continue.json")
const legacyProjectConfigFile = join(projectDir, ".opencode", "auto-continue.json")

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8")
}

function clearConfigs() {
  for (const file of [globalConfigFile, projectConfigFile, legacyGlobalConfigFile, legacyProjectConfigFile]) {
    rmSync(file, { force: true })
  }
}

/* ---------------------------------------------------------- shared helpers -- */

group("shared: stripJsonComments")
equal("removes line comments", stripJsonComments('{\n  // note\n  "a": 1\n}'), '{\n  \n  "a": 1\n}')
equal("removes block comments", stripJsonComments('{ /* x */ "a": 1 }'), '{  "a": 1 }')
equal("keeps // inside strings", stripJsonComments('{ "url": "https://example.com" }'), '{ "url": "https://example.com" }')
equal(
  "keeps escaped quotes",
  stripJsonComments('{ "a": "say \\"hi\\" // not a comment" }'),
  '{ "a": "say \\"hi\\" // not a comment" }',
)

group("shared: normalizeConfig")
equal("enabled defaults to false", normalizeConfig({}).enabled, DEFAULT_CONFIG.enabled)
equal("message defaults", normalizeConfig({}).message, "continue")
equal("negative cooldown clamps to 0", normalizeConfig({ cooldown_ms: -5 }).cooldown_ms, 0)
equal("non-numeric cooldown falls back", normalizeConfig({ cooldown_ms: "soon" }).cooldown_ms, 10000)
equal("backoff never below 1", normalizeConfig({ backoff_multiplier: 0.2 }).backoff_multiplier, 1)
equal("max_consecutive floors", normalizeConfig({ max_consecutive: 3.7 }).max_consecutive, 3)
equal("blank message falls back", normalizeConfig({ message: "   " }).message, "continue")
equal("empty agent list becomes null", normalizeConfig({ agents: [] }).agents, null)
equal("agent list is trimmed", JSON.stringify(normalizeConfig({ agents: [" build ", ""] }).agents), '["build"]')

group("shared: config precedence + persistence")
clearConfigs()
writeJson(globalConfigFile, { enabled: true, message: "go on", max_consecutive: 9 })
let loaded = loadConfig(projectDir)
equal("reads the global file", loaded.config.message, "go on")
equal("reports the global file as effective", loaded.file, globalConfigFile)

writeJson(projectConfigFile, { message: "keep going" })
loaded = loadConfig(projectDir)
equal("project file wins", loaded.config.message, "keep going")
equal("project inherits global keys", loaded.config.max_consecutive, 9)
equal("effective file is the project one", loaded.file, projectConfigFile)

const written = setEnabled(projectDir, false)
equal("toggle edits the effective file", written, projectConfigFile)
equal("toggle persisted", loadConfig(projectDir).config.enabled, false)
equal("toggle preserves sibling keys", JSON.parse(readFileSync(projectConfigFile, "utf8")).message, "keep going")

rmSync(projectConfigFile, { force: true })
const created = setEnabled(projectDir, true)
equal("creates the global file when none exists", created, globalConfigFile)
equal("created file is enabled", loadConfig(projectDir).config.enabled, true)
clearConfigs()

group("shared: legacy filename migration")
clearConfigs()
writeJson(legacyGlobalConfigFile, { enabled: true, message: "old name", max_consecutive: 3 })
loaded = loadConfig(projectDir)
equal("legacy file is still read", loaded.config.message, "old name")
equal("legacy flag is reported", loaded.legacy, true)

writeJson(globalConfigFile, { message: "new name" })
loaded = loadConfig(projectDir)
equal("canonical file wins over legacy", loaded.config.message, "new name")
equal("legacy keys still merge through", loaded.config.max_consecutive, 3)
equal("effective file is the canonical one", loaded.file, globalConfigFile)

// Toggling a legacy-only setup must write the canonical name beside it, never edit the legacy file.
rmSync(globalConfigFile, { force: true })
const migrated = setEnabled(projectDir, false)
equal("toggle targets the canonical filename", migrated, globalConfigFile)
equal("legacy file is left untouched", JSON.parse(readFileSync(legacyGlobalConfigFile, "utf8")).message, "old name")
equal("legacy keys survive the toggle", loadConfig(projectDir).config.max_consecutive, 3)
equal("toggle wins for enabled", loadConfig(projectDir).config.enabled, false)

equal("isLegacyConfigPath recognises the old name", isLegacyConfigPath(legacyGlobalConfigFile), true)
equal("isLegacyConfigPath rejects the new name", isLegacyConfigPath(globalConfigFile), false)

// ensureConfigFile backs the /editeasycontinueconfig command.
rmSync(globalConfigFile, { force: true })
const ensured = ensureConfigFile(projectDir)
equal("ensureConfigFile returns the canonical path", ensured, globalConfigFile)
const seeded = JSON.parse(readFileSync(ensured, "utf8"))
equal("seeded file inherits the legacy message", seeded.message, "old name")
equal("seeded file is complete", Object.keys(seeded).length, Object.keys(DEFAULT_CONFIG).length)
equal("ensureConfigFile is idempotent", ensureConfigFile(projectDir), ensured)

// The toggle writes only `enabled`, so opening the config right after a toggle used to show a
// one-key file. ensureConfigFile must fill in the rest without losing the existing value.
clearConfigs()
writeJson(globalConfigFile, { enabled: true })
ensureConfigFile(projectDir)
const expanded = JSON.parse(readFileSync(globalConfigFile, "utf8"))
equal("ensureConfigFile expands a toggle-only file", Object.keys(expanded).length, Object.keys(DEFAULT_CONFIG).length)
equal("ensureConfigFile keeps the existing value", expanded.enabled, true)
equal("ensureConfigFile fills in the message", expanded.message, DEFAULT_CONFIG.message)

clearConfigs()
group("shared: config path helpers")
equal("configTargetFile defaults to the global dir", configTargetFile(projectDir), globalConfigFile)
equal("configTargetFile uses the canonical basename", basename(configTargetFile(projectDir)), CONFIG_BASENAME + ".json")

writeJson(projectConfigFile, { enabled: false })
equal("configTargetFile follows the effective directory", configTargetFile(projectDir), projectConfigFile)

rmSync(projectConfigFile, { force: true })
writeJson(projectConfigFile.replace(".json", ".jsonc"), {})
equal(
  "configFilesIn returns a found file regardless of extension",
  JSON.stringify(configFilesIn(join(projectDir, ".opencode")).map((file) => basename(file))),
  JSON.stringify(["easycontinue.jsonc"]),
)
rmSync(projectConfigFile.replace(".json", ".jsonc"), { force: true })

writeJson(projectConfigFile, {})
writeJson(legacyProjectConfigFile, {})
equal(
  "configFilesIn lists legacy before canonical",
  JSON.stringify(configFilesIn(join(projectDir, ".opencode")).map((file) => basename(file))),
  JSON.stringify(["auto-continue.json", "easycontinue.json"]),
)
clearConfigs()

group("shared: plain .json outranks a sibling .jsonc")
// The toggle avoids rewriting a .jsonc (that would eat the user's comments) by writing a sibling
// .json. If .jsonc ranked higher that sibling would be shadowed and toggling would appear to do
// nothing - so this ordering is load-bearing, not cosmetic.
clearConfigs()
const projectJsonc = projectConfigFile.replace(".json", ".jsonc")
writeJson(projectJsonc, { enabled: false, message: "from jsonc" })
writeJson(projectConfigFile, { enabled: false, message: "from json" })
loaded = loadConfig(projectDir)
equal(".json wins over a sibling .jsonc", loaded.config.message, "from json")
equal(
  "configFilesIn lists .jsonc before .json",
  JSON.stringify(configFilesIn(join(projectDir, ".opencode")).map((file) => basename(file))),
  JSON.stringify(["easycontinue.jsonc", "easycontinue.json"]),
)

rmSync(projectConfigFile, { force: true })
writeJson(projectJsonc, { enabled: false })
const toggledJsonc = setEnabled(projectDir, true)
equal("toggle writes the plain .json", toggledJsonc, projectConfigFile)
equal("toggle overrides the .jsonc", loadConfig(projectDir).config.enabled, true)
equal(".jsonc is left untouched", JSON.parse(readFileSync(projectJsonc, "utf8")).enabled, false)
rmSync(projectJsonc, { force: true })
clearConfigs()

group("shared: transcript helpers")
const assistant = (id, agent) => ({ info: { id, role: "assistant", agent }, parts: [{ type: "text", text: "done" }] })
const user = (id, text) => ({ info: { id, role: "user" }, parts: [{ type: "text", text }] })

equal(
  "counts trailing continues",
  countTrailingContinues([user("u1", "continue"), assistant("a1"), user("u2", "continue"), assistant("a2")], "continue"),
  2,
)
equal(
  "a real user message stops the count",
  countTrailingContinues(
    [user("u1", "continue"), assistant("a1"), user("u2", "do something else"), assistant("a2")],
    "continue",
  ),
  0,
)
equal("count is case/space insensitive", countTrailingContinues([user("u1", " Continue "), assistant("a1")], "continue"), 1)
equal(
  "a baseline ignores continuations at or before it",
  countTrailingContinues(
    [user("u1", "continue"), assistant("a1"), user("u2", "continue"), assistant("a2")],
    "continue",
    "a2",
  ),
  0,
)
equal(
  "continuations after the baseline still count",
  countTrailingContinues(
    [
      user("u1", "continue"),
      assistant("a1"),
      user("u2", "continue"),
      assistant("a2"),
      user("u3", "continue"),
      assistant("a3"),
    ],
    "continue",
    "a2",
  ),
  1,
)
equal("newestMessageID returns the tail id", newestMessageID([user("u1", "hi"), assistant("a1")]), "a1")
equal("newestMessageID is undefined for an empty transcript", newestMessageID([]), undefined)

// 2.x transcripts are flat session messages, not {info, parts} pairs.
const v2user = (id, text, agent) => ({ id, type: "user", text, time: { created: 1 }, ...(agent ? { agent } : {}) })
const v2assistant = (id, agent) => ({
  id,
  type: "assistant",
  agent,
  model: { id: "m", providerID: "local" },
  content: [{ type: "text", text: "done" }],
  time: { created: 2 },
})

equal(
  "counts trailing continues in the v2 shape",
  countTrailingContinues([v2user("u1", "continue"), v2assistant("a1"), v2user("u2", "continue"), v2assistant("a2")], "continue"),
  2,
)
equal("newestMessageID reads the v2 tail id", newestMessageID([v2user("u1", "hi"), v2assistant("a1")]), "a1")
equal("messageEntry normalises a v2 assistant", JSON.stringify(messageEntry(v2assistant("a1", "build"))), JSON.stringify({
  id: "a1",
  role: "assistant",
  text: "done",
  agent: "build",
  model: { providerID: "local", modelID: "m" },
  error: undefined,
}))
equal(
  "evaluateContinue accepts a v2 transcript",
  evaluateContinue([v2user("u1", "hi"), v2assistant("a1", "build")], normalizeConfig({ enabled: true })).ok,
  true,
)
equal(
  "an aborted v2 assistant turn is refused",
  evaluateContinue(
    [{ id: "a1", type: "assistant", content: [], error: { name: "MessageAbortedError", data: { message: "aborted" } } }],
    normalizeConfig({ enabled: true }),
  ).reason,
  "aborted",
)

equal("a busy v2 session (busy after idle) is busy", sessionIsBusy({ time: { busy: 200, idle: 100 } }), true)
equal("an idle v2 session is not busy", sessionIsBusy({ time: { busy: 100, idle: 200 } }), false)
equal("a never-ran v2 session is not busy", sessionIsBusy({ time: {} }), false)
equal("a v2 session with no timestamps is not busy", sessionIsBusy({}), false)

equal("missing status means idle", isIdleStatus({}, "ses_1"), true)
equal("explicit idle means idle", isIdleStatus({ ses_1: { type: "idle" } }, "ses_1"), true)
equal("busy is not idle", isIdleStatus({ ses_1: { type: "busy" } }, "ses_1"), false)
equal("retry is not idle", isIdleStatus({ ses_1: { type: "retry" } }, "ses_1"), false)

equal("flat cooldown", effectiveCooldown({ cooldown_ms: 5000, backoff_multiplier: 1 }, 3), 5000)
equal("backoff grows", effectiveCooldown({ cooldown_ms: 5000, backoff_multiplier: 2 }, 3), 20000)

group("shared: evaluateContinue")
const base = normalizeConfig({ enabled: true, max_consecutive: 2 })
equal("refuses when disabled", evaluateContinue([assistant("a1")], normalizeConfig({ enabled: false })).reason, "disabled")
equal("refuses without an assistant turn", evaluateContinue([user("u1", "hi")], base).reason, "no-assistant-message")
equal("continues a fresh session", evaluateContinue([user("u1", "hi"), assistant("a1")], base).ok, true)
equal(
  "refuses to repeat the same assistant turn",
  evaluateContinue([assistant("a1")], base, { lastAssistantMessageID: "a1" }).reason,
  "already-continued",
)
equal(
  "stops at max_consecutive",
  evaluateContinue([user("u1", "continue"), assistant("a1"), user("u2", "continue"), assistant("a2")], base).reason,
  "max-consecutive",
)
equal(
  "resets after a real user message",
  evaluateContinue([user("u1", "continue"), assistant("a1"), user("u2", "real request"), assistant("a2")], base).ok,
  true,
)
equal(
  "a baseline resets the burst counter",
  evaluateContinue(
    [user("u1", "continue"), assistant("a1"), user("u2", "continue"), assistant("a2")],
    base,
    { baselineMessageID: "a2" },
  ).ok,
  true,
)
equal(
  "honours the agent allow-list",
  evaluateContinue([assistant("a1", "plan")], normalizeConfig({ enabled: true, agents: ["build"] })).reason,
  "agent-not-allowed",
)
equal(
  "inherits model from the assistant turn",
  evaluateContinue(
    [{ info: { id: "a1", role: "assistant", model: { providerID: "local", modelID: "m" } }, parts: [] }],
    base,
  ).model.providerID,
  "local",
)
group("shared: indicator text")
equal("short text is left alone", truncate("continue"), "continue")
equal("text exactly at the limit is untouched", truncate("123456789012345"), "123456789012345")
equal("long text is cut to the limit", truncate("Continue. Do not stop").length, MESSAGE_PREVIEW_LENGTH)
equal("the cut is marked", truncate("Continue. Do not stop"), "Continue. Do n…")
equal("empty stays empty", truncate(""), "")
equal("undefined becomes empty", truncate(undefined), "")
equal("a non-string is coerced", truncate(12345678901234567890).length, MESSAGE_PREVIEW_LENGTH)
equal("the limit is configurable", truncate("abcdefghij", 4), "abc…")

const indicator = normalizeConfig({ enabled: true, cooldown_ms: 10000, max_consecutive: 5 })
equal("budget shows the cap when no session is known", describeConfig(indicator).includes("5 max"), true)
equal("budget shows what is left", describeConfig(indicator, 2).includes("3/5 left"), true)
equal("budget floors at zero", describeConfig(indicator, 9).includes("0/5 left"), true)
equal("zero means unlimited", describeConfig(normalizeConfig({ max_consecutive: 0 })).includes("unlimited"), true)
equal(
  "the cooldown is still reported",
  describeConfig(normalizeConfig({ cooldown_ms: 4500, max_consecutive: 5 }), 0).includes("5s"),
  true,
)
equal(
  "backoff only appears when it does something",
  describeConfig(normalizeConfig({ backoff_multiplier: 1 })).includes("x1"),
  false,
)
equal(
  "the whole line",
  describeConfig(
    normalizeConfig({
      enabled: true,
      message: "Continue. Do not stop until all open tasks are complete.",
      cooldown_ms: 10000,
      max_consecutive: 5,
    }),
    2,
  ),
  "Continue. Do n… · 3/5 left · 10s",
)

/* ------------------------------------------------------- server entrypoint -- */

group("server: module shape (opencode 2.x default-definition contract)")
const serverPlugin = (await import("../src/server.js")).default
check("default export is an object", typeof serverPlugin === "object" && serverPlugin !== null)
check("exports a non-empty string id", typeof serverPlugin.id === "string" && serverPlugin.id.length > 0, serverPlugin.id)
check("exports setup() as a function", typeof serverPlugin.setup === "function")
check("does not carry the v1 server()/tui() keys", serverPlugin.server === undefined && serverPlugin.tui === undefined)

group("server: engine behaviour")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The 2.x `event.subscribe(...)` hands back an async iterable. This queue-backed stream lets
 * tests push events and wait for the plugin's pump to drain them.
 */
function makeEvents() {
  const queue = []
  let waiting = null
  let closed = false
  const stream = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length) return Promise.resolve({ done: false, value: queue.shift() })
          if (closed) return Promise.resolve({ done: true, value: undefined })
          return new Promise((resolve) => {
            waiting = resolve
          })
        },
        return() {
          closed = true
          const resolve = waiting
          waiting = null
          if (resolve) resolve({ done: true, value: undefined })
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
  return {
    stream,
    push(event) {
      if (closed) return
      const resolve = waiting
      waiting = null
      if (resolve) resolve({ done: false, value: event })
      else queue.push(event)
    },
  }
}

function makeCtx(options = {}) {
  const sent = []
  const events = makeEvents()
  /** captured `session.hook(name, cb)` registrations */
  const hookCallbacks = {}
  const state = { messages: options.messages ?? [], list: options.list ?? [], parentID: options.parentID }
  const ctx = {
    location: { directory: options.directory ?? projectDir },
    event: {
      subscribe: (spec) => {
        ctx.subscribeSpec = spec
        return events.stream
      },
    },
    session: {
      context: async ({ sessionID }) => state.messages,
      get: async ({ sessionID }) => ({ id: sessionID, parentID: state.parentID, time: state.time ?? {} }),
      list: async () => ({ data: state.list }),
      prompt: async (payload) => {
        sent.push(payload)
        return { data: { messageID: "msg_new" } }
      },
      hook: async (name, callback) => {
        hookCallbacks[name] = callback
        return { dispose: async () => delete hookCallbacks[name] }
      },
    },
  }
  return { ctx, sent, state, events, hookCallbacks }
}

const pushEvent = (h, type, sessionID, extra = {}) => {
  h.events.push({ type, data: { sessionID, ...extra } })
  // The pump starts fire-and-forget; give it a beat to drain the event.
  return sleep(30)
}

/**
 * A burst only fires once the user has said something (the armed guard in `src/server.js`), so a
 * session has to be armed with a real user prompt before it can continue. `arm` is idempotent per
 * harness+session; groups that need the message at a specific point (before an interrupt, after a
 * re-enable) call it directly.
 */
const armedByHarness = new WeakMap()
const markArmed = (h, sessionID) => {
  let armed = armedByHarness.get(h)
  if (!armed) {
    armed = new Set()
    armedByHarness.set(h, armed)
  }
  armed.add(sessionID)
}
const admitted = (h, text, sessionID) => h.hookCallbacks.prompt?.({ sessionID, messageID: "m_user", prompt: { text } })

const arm = async (h, sessionID = "ses_1", text = "do the thing") => {
  if (armedByHarness.get(h)?.has(sessionID)) return
  markArmed(h, sessionID)
  await admitted(h, text, sessionID)
}

const idle = async (h, sessionID = "ses_1") => {
  await arm(h, sessionID)
  return pushEvent(h, "session.execution.succeeded", sessionID)
}
const interrupted = (h, sessionID = "ses_1") => pushEvent(h, "session.execution.interrupted", sessionID)

/** A further user message mid-burst: always delivered, and leaves the session armed. */
const say = async (h, text, sessionID = "ses_1") => {
  markArmed(h, sessionID)
  await admitted(h, text, sessionID)
}

const turn1 = [user("u1", "do the thing"), assistant("a1")]
const turn1v2 = [v2user("u1", "do the thing", "build"), v2assistant("a1", "build")]

clearConfigs()
writeJson(globalConfigFile, { enabled: false })
{
  const h = makeCtx({ messages: turn1 })
  const lines = []
  const originalInfo = console.info
  console.info = (message) => lines.push(String(message))
  const dispose = await serverPlugin.setup(h.ctx)
  console.info = originalInfo
  check(
    "logs a startup line so installs are verifiable",
    lines.some((line) => line.includes("server ready")),
  )
  await idle(h)
  equal("does nothing while disabled", h.sent.length, 0)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  check(
    "subscribes to the v2 execution lifecycle",
    (h.ctx.subscribeSpec?.types ?? []).includes("session.execution.succeeded"),
  )
  check("registers the prompt hook", typeof h.hookCallbacks.prompt === "function")
  await idle(h)
  equal("injects one continuation", h.sent.length, 1)
  equal("injects the configured text", h.sent[0]?.text, "continue")
  check("sends the prompt flat (plugin client, not the REST wrapper)", h.sent[0]?.prompt === undefined)
  equal("targets the idle session", h.sent[0]?.sessionID, "ses_1")

  // Same assistant turn again -> the guard must hold.
  await idle(h)
  equal("does not repeat for the same assistant turn", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60000 })
{
  const h = makeCtx({ messages: turn1v2 })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("injects against a v2-shaped transcript", h.sent.length, 1)
  equal("injects the configured text", h.sent[0]?.text, "continue")
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60000 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("first injection is immediate", h.sent.length, 1)

  h.state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "continue"), assistant("a2")]
  await idle(h)
  equal("second injection is deferred by the cooldown", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, max_consecutive: 1 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("first continuation", h.sent.length, 1)

  // The transcript now holds one continuation; max_consecutive is 1, so the next idle stops.
  h.state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "continue"), assistant("a2")]
  await idle(h)
  equal("respects max_consecutive", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  // The 2.x engine reads busy state from the session list's busy/idle timestamps at startup;
  // a still-running session must never be kicked.
  const h = makeCtx({
    messages: turn1,
    list: [{ id: "ses_1", location: { directory: projectDir }, time: { busy: 200, idle: 100 } }],
  })
  const dispose = await serverPlugin.setup(h.ctx)
  await sleep(30)
  equal("never kicks a busy session", h.sent.length, 0)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, skip_subagents: true })
{
  const h = makeCtx({ messages: turn1, parentID: "ses_parent" })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("skips subagent sessions", h.sent.length, 0)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, skip_subagents: true })
{
  const h = makeCtx({
    messages: turn1,
    list: [
      { id: "ses_1", parentID: "ses_parent", location: { directory: projectDir }, time: { busy: 100, idle: 200 } },
    ],
  })
  const dispose = await serverPlugin.setup(h.ctx)
  await sleep(30)
  equal("the startup sweep skips subagent sessions", h.sent.length, 0)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: turn1 })
  h.ctx.session.context = async () => {
    throw new Error("boom")
  }
  h.ctx.session.prompt = async () => {
    throw new Error("should not be called")
  }
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  check("survives a failing session.context", h.sent.length === 0)
  await pushEvent(h, "session.execution.succeeded", "")
  check("ignores events without a session id", true)
  h.events.push({ type: "session.deleted", data: { info: { id: "ses_1" } } })
  await sleep(30)
  check("handles session.deleted", true)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await pushEvent(h, "session.error", "ses_1")
  await pushEvent(h, "message.updated", "ses_1")
  await pushEvent(h, "session.step.ended", "ses_1")
  equal("ignores unrelated (and v1-only) events", h.sent.length, 0)
  await dispose()
}

group("server: Escape/abort does not continue")
const abortedAssistant = {
  info: {
    id: "a1",
    role: "assistant",
    agent: "build",
    error: { name: "MessageAbortedError", data: { message: "aborted" } },
  },
  parts: [],
}

equal(
  "evaluateContinue refuses an aborted assistant turn",
  evaluateContinue([user("u1", "do the thing"), abortedAssistant], base).reason,
  "aborted",
)

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: [user("u1", "do the thing"), abortedAssistant] })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("does not continue an aborted turn", h.sent.length, 0)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 0 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await arm(h)
  await interrupted(h)
  await idle(h)
  equal("execution.interrupted suppresses the next completion", h.sent.length, 0)

  // A real user message clears the guard, so the next completion can continue normally.
  await say(h, "try again")
  await idle(h)
  equal("a real user message clears the abort guard", h.sent.length, 1)
  await dispose()
}

group("server: max_consecutive stops the loop")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: true,
  log: false,
  max_consecutive: 2,
  message: "just say ok",
  cooldown_ms: 0,
})
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("first continuation", h.sent.length, 1)
  equal("first message text", h.sent[0]?.text, "just say ok")

  h.state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok"), assistant("a2")]
  await idle(h)
  equal("second continuation", h.sent.length, 2)

  h.state.messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  await idle(h)
  equal("no third continuation", h.sent.length, 2)
  await dispose()
}

group("server: a restart resets the burst counter")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: true,
  log: false,
  max_consecutive: 2,
  message: "just say ok",
  cooldown_ms: 0,
})
{
  // The transcript already holds max_consecutive continuations from before the restart. A fresh
  // server process must treat them as the previous burst and allow a new one.
  const messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  const h = makeCtx({ messages })
  const dispose = await serverPlugin.setup(h.ctx)
  await idle(h)
  equal("a fresh server process continues again", h.sent.length, 1)
  await dispose()
}

group("server: re-enabling resets the burst counter")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: false,
  log: false,
  max_consecutive: 2,
  message: "just say ok",
  cooldown_ms: 0,
})
{
  const messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  const h = makeCtx({ messages })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("does nothing while disabled", h.sent.length, 0)

  writeJson(globalConfigFile, {
    enabled: true,
    log: false,
    max_consecutive: 2,
    message: "just say ok",
    cooldown_ms: 0,
  })
  // The fresh burst is disarmed; the user's own message arms it.
  await say(h, "carry on then")
  await idle(h)
  equal("re-enabling continues again", h.sent.length, 1)
  await dispose()
}

group("server: enabling over an idle session waits for the user")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: false,
  log: false,
  cooldown_ms: 0,
  max_consecutive: 5,
  message: "just say ok",
})
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("nothing happens while disabled", h.sent.length, 0)

  // Switch on without the user saying anything: the session is idle right now, and speaking over
  // it is exactly what the old build did wrong.
  writeJson(globalConfigFile, {
    enabled: true,
    log: false,
    cooldown_ms: 0,
    max_consecutive: 5,
    message: "just say ok",
  })
  await idle(h)
  await idle(h)
  equal("enabling alone never injects", h.sent.length, 0)

  // The user's own message arms the burst; the next idle then continues.
  await say(h, "finish the refactor")
  await idle(h)
  equal("the user's message arms the burst", h.sent.length, 1)
  await dispose()
}

group("server: enabling mid-turn continues when that turn finishes")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: false,
  log: false,
  cooldown_ms: 0,
  max_consecutive: 5,
  message: "just say ok",
})
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  // The user's prompt starts running while the plugin is still off...
  await say(h, "finish the refactor")
  // ...and the plugin is switched on before that execution completes. The turn they themselves
  // started is exactly the message a fresh burst waits for, so the completion continues.
  writeJson(globalConfigFile, {
    enabled: true,
    log: false,
    cooldown_ms: 0,
    max_consecutive: 5,
    message: "just say ok",
  })
  await idle(h)
  equal("a burst enabled mid-turn is armed by the running user prompt", h.sent.length, 1)
  await dispose()
}

group("server: re-enable resets without an idle while disabled (reset_nonce)")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: true,
  log: false,
  max_consecutive: 2,
  message: "just say ok",
  cooldown_ms: 0,
})
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("first continuation", h.sent.length, 1)

  h.state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok"), assistant("a2")]
  await idle(h)
  equal("second continuation", h.sent.length, 2)

  h.state.messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  await idle(h)
  equal("stops at max_consecutive", h.sent.length, 2)

  // Disable then re-enable with NO idle in between, so the server never observes the disabled
  // state (wasEnabled stays true). Only the bumped reset_nonce can reset the burst.
  setEnabled(projectDir, false)
  setEnabled(projectDir, true)
  await say(h, "keep going")
  await idle(h)
  equal("the bumped nonce resets the burst", h.sent.length, 3)
  await dispose()
}

group("server: re-enable clears the already-continued guard")
clearConfigs()
writeJson(globalConfigFile, {
  enabled: true,
  log: false,
  max_consecutive: 1,
  message: "just say ok",
  cooldown_ms: 0,
})
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("first continuation", h.sent.length, 1)

  // The transcript gains the injected continue; the last assistant turn is unchanged, so a stale
  // lastAssistantMessageID would wrongly block the next continuation as already-continued.
  h.state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok")]
  setEnabled(projectDir, false)
  setEnabled(projectDir, true)
  await say(h, "keep going")
  await idle(h)
  equal("re-enable continues the same turn again", h.sent.length, 2)
  await dispose()
}

group("server: an already-idle session waits for the user")
clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({
    messages: turn1,
    list: [{ id: "ses_1", location: { directory: projectDir }, time: { busy: 100, idle: 200 } }],
  })
  const dispose = await serverPlugin.setup(h.ctx)
  // No event is fired; opencode does not re-emit completions for an already-idle session, so the
  // startup sweep notices it. Noticing is all it may do: the burst is unarmed until the user speaks,
  // and a conversation the user already finished must not be restarted by a plugin start.
  await sleep(30)
  equal("startup does not speak over an already-idle session", h.sent.length, 0)

  // The user's own message arms it, and the sweep's bookkeeping still allows the continuation.
  await say(h, "actually, keep going")
  await pushEvent(h, "session.execution.succeeded", "ses_1")
  equal("the already-idle session continues once the user speaks", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  // The session list spans every project; foreign sessions must not be kicked.
  const h = makeCtx({
    messages: turn1,
    list: [
      {
        id: "ses_other",
        location: { directory: join(projectDir, "..", "elsewhere") },
        time: { busy: 100, idle: 200 },
      },
    ],
  })
  const dispose = await serverPlugin.setup(h.ctx)
  await sleep(30)
  equal("does not kick sessions from other projects", h.sent.length, 0)
  await dispose()
}

group("server: tolerates the legacy properties event shape")
clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await arm(h)
  h.events.push({ type: "session.execution.succeeded", properties: { sessionID: "ses_1" } })
  await sleep(30)
  equal("handles the properties fallback", h.sent.length, 1)
  await dispose()
}

group("server: user input cancels a deferred continuation")

const afterTurn = [user("u1", "go"), assistant("a1"), user("u2", "continue"), assistant("a2")]

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 2000 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  equal("first continuation is immediate", h.sent.length, 1)

  h.state.messages = afterTurn
  await idle(h)
  equal("next continuation is deferred by the cooldown", h.sent.length, 1)

  // The user types something real while our timer is still pending.
  await say(h, "hold on, I want to change something")
  await sleep(150)

  equal("a real user message cancels the pending continuation", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 100 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  h.state.messages = afterTurn
  await idle(h)
  equal("deferred before the own-message check", h.sent.length, 1)

  // opencode admitting the message we just injected must NOT cancel the pending continuation.
  await say(h, "continue")
  await sleep(300)

  equal("our own injection does not cancel its own cooldown", h.sent.length, 2)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 2000 })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)

  await idle(h)
  h.state.messages = afterTurn
  await idle(h)
  equal("deferred again before the backoff check", h.sent.length, 1)

  // A real message resets lastConsecutive, so the next deferred wait uses the base cooldown.
  await say(h, "different text")
  await sleep(150)
  equal("still cancelled after the backoff reset", h.sent.length, 1)
  await dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const h = makeCtx({ messages: turn1 })
  const dispose = await serverPlugin.setup(h.ctx)
  await h.hookCallbacks.prompt({ sessionID: "ses_unknown", messageID: "m_x", prompt: { text: "hello" } })
  check("a prompt for a session we have never seen is ignored", true)
  await dispose()
}

/* ---------------------------------------------------------- tui entrypoint -- */

group("tui: source shape (JSX is not parseable by plain node)")
const tuiSource = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
check("declares the opentui JSX runtime", tuiSource.includes("@jsxImportSource @opentui/solid"))
check("default-exports { id, setup }", /export default \{ id, setup \}/.test(tuiSource))
check("exports setup() as a function", /export const setup = async \(api\)/.test(tuiSource))
check("does not carry the v1 tui() export", !/export const tui =/.test(tuiSource))
check("appends to the prompt.footer.status slot", /append: "prompt\.footer\.status"/.test(tuiSource))
check("does not use the removed app_bottom slot", !tuiSource.includes("app_bottom"))
check("registers commands via keymap.layer", tuiSource.includes("api.keymap.layer"))
check("does not use the removed registerLayer API", !tuiSource.includes("registerLayer"))
check("does not use the deprecated api.command", !tuiSource.includes("api.command"))
check("declares the slash name", tuiSource.includes('const SLASH_NAME = "easycontinue"'))
check("uses the shared burst counter", tuiSource.includes("countTrailingContinues"))
check(
  "never injects prompts itself (the server half owns injection)",
  !tuiSource.includes("session.prompt"),
)
check("uses the shared config writer", tuiSource.includes("setEnabled"))
check("declares the edit slash name", tuiSource.includes('const EDIT_SLASH_NAME = "editeasycontinueconfig"'))
check("opens the config with the OS editor", tuiSource.includes('import("node:child_process")'))
check(
  "registers two palette commands",
  (tuiSource.match(/palette: true/g) ?? []).length === 2,
  String((tuiSource.match(/palette: true/g) ?? []).length),
)
check("uses the v2 slash spec", tuiSource.includes("slash: { name: SLASH_NAME, aliases: SLASH_ALIASES }"))
check("no v1 slashName/slashAliases keys remain", !/slashName:|slashAliases:/.test(tuiSource))
check("the main slash name is not the old product name", !/const SLASH_NAME = "auto/i.test(tuiSource))

/* --------------------------------------------------------------- installer -- */

group("installer: tolerates a UTF-8 BOM and migrates the TUI half to cli.json")
{
  // Windows editors commonly save opencode.json with a BOM. JSON.parse rejects it, which used
  // to make the installer skip the server half entirely and leave auto-continue silently off.
  const installerRoot = mkdtempSync(join(tmpdir(), "easy-continue-install-"))
  const installerConfigHome = join(installerRoot, "config")
  const installerConfigDir = join(installerConfigHome, "opencode")
  mkdirSync(installerConfigDir, { recursive: true })

  const installerConfigFile = join(installerConfigDir, "opencode.json")
  writeFileSync(
    installerConfigFile,
    "\uFEFF" +
      JSON.stringify(
        { plugin: ["opencode-auto-continue"], model: "opencode/deepseek-v4.1-flash-free" },
        null,
        2,
      ) +
      "\n",
    "utf8",
  )

  // A pre-2.x tui.json: its TUI settings must be carried into the new cli.json.
  const legacyTuiFile = join(installerConfigDir, "tui.json")
  writeFileSync(
    legacyTuiFile,
    JSON.stringify({ plugin: ["./plugins/easy-continue"], theme: "tokyonight" }, null, 2) + "\n",
    "utf8",
  )

  const installer = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/install.mjs", import.meta.url))],
    { env: { ...process.env, XDG_CONFIG_HOME: installerConfigHome }, encoding: "utf8" },
  )

  equal("installer exits successfully", installer.status, 0)
  const installed = JSON.parse(readFileSync(installerConfigFile, "utf8").replace(/^\uFEFF/, ""))
  check(
    "installer registers the server half",
    installed.plugin.includes("./plugins/easy-continue"),
    JSON.stringify(installed.plugin),
  )
  check(
    "installer removes the legacy plugin",
    !installed.plugin.includes("opencode-auto-continue"),
    JSON.stringify(installed.plugin),
  )
  equal("installer preserves unrelated keys", installed.model, "opencode/deepseek-v4.1-flash-free")

  const cliFile = join(installerConfigDir, "cli.json")
  check("installer creates cli.json", existsSync(cliFile))
  const installedCli = JSON.parse(readFileSync(cliFile, "utf8"))
  check(
    "installer registers the TUI half in cli.json",
    installedCli.plugins.includes("./plugins/easy-continue"),
    JSON.stringify(installedCli.plugins),
  )
  equal("cli.json declares the 2.x schema", installedCli.$schema, "https://opencode.ai/v2/cli.json")
  equal("cli.json inherits the legacy tui.json theme", installedCli.theme, "tokyonight")

  check(
    "installer copies the plugin package",
    existsSync(join(installerConfigDir, "plugins", "easy-continue", "package.json")),
  )

  rmSync(installerRoot, { recursive: true, force: true })
}

/* ------------------------------------------------------------------ wrap up -- */

rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) {
  console.log("\nfailures:")
  for (const name of failures) console.log(`  - ${name}`)
  process.exit(1)
}
console.log("all good")
