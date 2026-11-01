/**
 * EasyContinue - validation suite.
 *
 * Run with:  node test/validate.mjs
 *
 * Covers:
 *   1. the pure helpers in src/shared.js
 *   2. the auto-continue engine in src/server.js, driven through a mock opencode client
 *   3. the plugin module shape opencode's loader demands
 *      (see packages/opencode/src/plugin/shared.ts -> readV1Plugin / resolvePluginId)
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
  newestMessageID,
  normalizeConfig,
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

group("server: module shape (opencode readV1Plugin contract)")
const serverPlugin = (await import("../src/server.js")).default
check("default export is an object", typeof serverPlugin === "object" && serverPlugin !== null)
check("exports a non-empty string id", typeof serverPlugin.id === "string" && serverPlugin.id.length > 0, serverPlugin.id)
check("exports server() as a function", typeof serverPlugin.server === "function")
check("does not also export tui()", serverPlugin.tui === undefined)

group("server: engine behaviour")

function makeCtx(options = {}) {
  const sent = []
  const logs = []
  const state = { messages: options.messages ?? [], status: options.status ?? {}, parentID: options.parentID }
  const ctx = {
    directory: options.directory ?? projectDir,
    client: {
      session: {
        messages: async () => ({ data: state.messages }),
        status: async () => ({ data: state.status }),
        get: async () => ({ data: { id: "ses_1", parentID: state.parentID } }),
        prompt: async (payload) => {
          sent.push(payload)
          return { data: { id: "msg_new" } }
        },
        ...(options.promptAsync ? { promptAsync: async (payload) => sent.push(payload) } : {}),
      },
      app: { log: async (input) => logs.push(input) },
    },
  }
  return { ctx, sent, state, logs }
}

const idle = (hooks, sessionID = "ses_1") =>
  hooks.event({ event: { type: "session.idle", properties: { sessionID } } })

const say = (hooks, text, sessionID = "ses_1") =>
  hooks["chat.message"]({ sessionID }, { parts: [{ type: "text", text }] })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const turn1 = [user("u1", "do the thing"), assistant("a1")]

clearConfigs()
writeJson(globalConfigFile, { enabled: false })
{
  const { ctx, sent, logs } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  check(
    "logs a startup line so installs are verifiable",
    logs.some((entry) => String(entry?.body?.message).includes("server ready")),
  )
  await idle(hooks)
  equal("does nothing while disabled", sent.length, 0)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("injects one continuation", sent.length, 1)
  equal("injects the configured text", sent[0]?.body?.parts?.[0]?.text, "continue")
  equal("scopes the request to the project", sent[0]?.query?.directory, projectDir)
  equal("targets the idle session", sent[0]?.path?.id, "ses_1")

  // Same assistant turn again -> the guard must hold.
  await idle(hooks)
  equal("does not repeat for the same assistant turn", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60000 })
{
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("first injection is immediate", sent.length, 1)

  state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "continue"), assistant("a2")]
  await idle(hooks)
  equal("second injection is deferred by the cooldown", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, max_consecutive: 1 })
{
  const messages = [user("u1", "do the thing"), assistant("a1")]
  const { ctx, sent, state } = makeCtx({ messages })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("first continuation", sent.length, 1)

  // The transcript now holds one continuation; max_consecutive is 1, so the next idle stops.
  state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "continue"), assistant("a2")]
  await idle(hooks)
  equal("respects max_consecutive", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1, status: { ses_1: { type: "busy" } } })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("never injects into a busy session", sent.length, 0)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, skip_subagents: true })
{
  const { ctx, sent } = makeCtx({ messages: turn1, parentID: "ses_parent" })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("skips subagent sessions", sent.length, 0)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1, promptAsync: true })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("prefers promptAsync when available", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const ctx = {
    directory: projectDir,
    client: {
      session: {
        messages: async () => {
          throw new Error("boom")
        },
        status: async () => ({}),
        get: async () => ({}),
        prompt: async () => {
          throw new Error("should not be called")
        },
      },
      app: { log: async () => ({ data: true }) },
    },
  }
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  check("survives a failing client", true)
  await idle(hooks, "")
  check("ignores events without a session id", true)
  await hooks.event({ event: { type: "session.deleted", properties: { info: { id: "ses_1" } } } })
  check("handles session.deleted", true)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await hooks.event({ event: { type: "session.error", properties: { sessionID: "ses_1" } } })
  await hooks.event({ event: { type: "message.updated", properties: {} } })
  equal("ignores unrelated events", sent.length, 0)
  await hooks.dispose()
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
  const { ctx, sent } = makeCtx({ messages: [user("u1", "do the thing"), abortedAssistant] })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("does not continue an aborted turn", sent.length, 0)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 0 })
{
  const { ctx, sent } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "ses_1",
        error: { name: "MessageAbortedError", data: { message: "aborted" } },
      },
    },
  })
  await idle(hooks)
  equal("session.error abort suppresses the next idle", sent.length, 0)

  // A real user message clears the guard, so the next idle can continue normally.
  await say(hooks, "try again")
  await idle(hooks)
  equal("a real user message clears the abort guard", sent.length, 1)
  await hooks.dispose()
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
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  equal("first continuation", sent.length, 1)
  equal("first message text", sent[0]?.body?.parts?.[0]?.text, "just say ok")

  state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok"), assistant("a2")]
  await idle(hooks)
  equal("second continuation", sent.length, 2)

  state.messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  await idle(hooks)
  equal("no third continuation", sent.length, 2)
  await hooks.dispose()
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
  const { ctx, sent } = makeCtx({ messages })
  const hooks = await serverPlugin.server(ctx)
  await idle(hooks)
  equal("a fresh server process continues again", sent.length, 1)
  await hooks.dispose()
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
  const { ctx, sent } = makeCtx({ messages })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  equal("does nothing while disabled", sent.length, 0)

  writeJson(globalConfigFile, {
    enabled: true,
    log: false,
    max_consecutive: 2,
    message: "just say ok",
    cooldown_ms: 0,
  })
  await idle(hooks)
  equal("re-enabling continues again", sent.length, 1)
  await hooks.dispose()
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
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  equal("first continuation", sent.length, 1)

  state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok"), assistant("a2")]
  await idle(hooks)
  equal("second continuation", sent.length, 2)

  state.messages = [
    user("u1", "do the thing"),
    assistant("a1"),
    user("u2", "just say ok"),
    assistant("a2"),
    user("u3", "just say ok"),
    assistant("a3"),
  ]
  await idle(hooks)
  equal("stops at max_consecutive", sent.length, 2)

  // Disable then re-enable with NO idle in between, so the server never observes the disabled
  // state (wasEnabled stays true). Only the bumped reset_nonce can reset the burst.
  setEnabled(projectDir, false)
  setEnabled(projectDir, true)
  await idle(hooks)
  equal("the bumped nonce resets the burst", sent.length, 3)
  await hooks.dispose()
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
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  equal("first continuation", sent.length, 1)

  // The transcript gains the injected continue; the last assistant turn is unchanged, so a stale
  // lastAssistantMessageID would wrongly block the next continuation as already-continued.
  state.messages = [user("u1", "do the thing"), assistant("a1"), user("u2", "just say ok")]
  setEnabled(projectDir, false)
  setEnabled(projectDir, true)
  await idle(hooks)
  equal("re-enable continues the same turn again", sent.length, 2)
  await hooks.dispose()
}

group("server: startup kicks already-idle sessions")
clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1, status: { ses_1: { type: "idle" } } })
  const hooks = await serverPlugin.server(ctx)
  // No idle event is fired; opencode does not re-emit session.idle for an already-idle session,
  // so the startup sweep must pick it up.
  await sleep(50)
  equal("kicks the already-idle session on startup", sent.length, 1)
  await hooks.dispose()
}

group("server: v2 event shape")
clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false })
{
  const { ctx, sent } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await hooks.event({ event: { type: "session.idle", data: { sessionID: "ses_1" } } })
  equal("handles the v2 event shape", sent.length, 1)
  await hooks.dispose()
}

group("server: user input cancels a deferred continuation")

const afterTurn = [user("u1", "go"), assistant("a1"), user("u2", "continue"), assistant("a2")]

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60 })
{
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  check("exposes a chat.message hook", typeof hooks["chat.message"] === "function")

  await idle(hooks)
  equal("first continuation is immediate", sent.length, 1)

  state.messages = afterTurn
  await idle(hooks)
  equal("next continuation is deferred by the cooldown", sent.length, 1)

  // The user types something real while our timer is still pending.
  await say(hooks, "hold on, I want to change something")
  await sleep(180)

  equal("a real user message cancels the pending continuation", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60 })
{
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  state.messages = afterTurn
  await idle(hooks)
  equal("deferred before the own-message check", sent.length, 1)

  // opencode delivering the message we just injected must NOT reset our own cooldown.
  await say(hooks, "continue")
  await sleep(180)

  equal("our own injection does not cancel its own cooldown", sent.length, 2)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60 })
{
  const { ctx, sent, state } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)

  await idle(hooks)
  state.messages = afterTurn
  await idle(hooks)
  equal("deferred again before the backoff check", sent.length, 1)

  // A real message resets lastConsecutive, so the next deferred wait uses the base cooldown.
  await say(hooks, "different text")
  await sleep(180)
  equal("still cancelled after the backoff reset", sent.length, 1)
  await hooks.dispose()
}

clearConfigs()
writeJson(globalConfigFile, { enabled: true, log: false, cooldown_ms: 60 })
{
  const { ctx, sent } = makeCtx({ messages: turn1 })
  const hooks = await serverPlugin.server(ctx)
  await say(hooks, "message for a session we have never seen")
  check("a chat.message for an unknown session is ignored", true)
  await hooks.dispose()
}

/* ---------------------------------------------------------- tui entrypoint -- */

group("tui: source shape (JSX is not parseable by plain node)")
const tuiSource = readFileSync(new URL("../src/tui.tsx", import.meta.url), "utf8")
check("declares the opentui JSX runtime", tuiSource.includes("@jsxImportSource @opentui/solid"))
check("default-exports { id, tui }", /export default \{ id, tui \}/.test(tuiSource))
check("exports tui() as a function", /export const tui = async \(api\)/.test(tuiSource))
check("does not also export server()", !/export default \{ id, tui, server/.test(tuiSource))
check("registers the app_bottom host slot", /app_bottom/.test(tuiSource))
check("declares the slash name", tuiSource.includes('const SLASH_NAME = "easycontinue"'))
check("registers the palette command via the keymap API", tuiSource.includes("api.keymap.registerLayer"))
check("does not use the deprecated api.command", !tuiSource.includes("api.command"))
check("uses the shared decision engine", tuiSource.includes("evaluateContinue"))
check("uses the shared config writer", tuiSource.includes("setEnabled"))
check("declares the edit slash name", tuiSource.includes('const EDIT_SLASH_NAME = "editeasycontinueconfig"'))
check("opens the config with the OS editor", tuiSource.includes('import("node:child_process")'))
check(
  "registers two palette commands",
  (tuiSource.match(/namespace: "palette"/g) ?? []).length === 2,
  String((tuiSource.match(/namespace: "palette"/g) ?? []).length),
)
check(
  "no slash command carries the old product name",
  !/slashName: "auto/i.test(tuiSource) && !/slashAliases: \["autocontinue"/i.test(tuiSource),
)

/* --------------------------------------------------------------- installer -- */

group("installer: tolerates a UTF-8 BOM in opencode.json")
{
  // Windows editors commonly save opencode.json with a BOM. JSON.parse rejects it, which used
  // to make the installer skip the server half entirely and leave auto-continue silently off.
  const installerRoot = mkdtempSync(join(tmpdir(), "easy-continue-install-"))
  const installerConfigHome = join(installerRoot, "config")
  const installerConfigDir = join(installerConfigHome, "opencode")
  mkdirSync(installerConfigDir, { recursive: true })

  const installerConfigFile = join(installerConfigDir, "opencode.json")
  const installerTuiFile = join(installerConfigDir, "tui.json")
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

  const installedTui = JSON.parse(readFileSync(installerTuiFile, "utf8"))
  check(
    "installer registers the TUI half",
    installedTui.plugin.includes("./plugins/easy-continue"),
    JSON.stringify(installedTui.plugin),
  )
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
