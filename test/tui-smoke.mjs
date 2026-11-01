#!/usr/bin/env node
/**
 * EasyContinue - TUI smoke test.
 *
 *   node test/tui-smoke.mjs
 *
 * src/tui.tsx is JSX, so plain node cannot import it. This script builds a throwaway
 * workspace, transpiles the real plugin with esbuild (fetched via npx), stubs
 * `solid-js` and `@opentui/solid/jsx-runtime`, and then drives the genuine plugin code:
 * slot registration, slash command registration, toggling and kick-on-enable.
 *
 * Needs network access the first time so npx can fetch esbuild.
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workspace = mkdtempSync(join(tmpdir(), "easy-continue-smoke-"))

let passed = 0
const failures = []
const check = (name, ok, detail) => {
  if (ok) {
    passed++
    console.log(`  ok   ${name}`)
    return
  }
  failures.push(name)
  console.log(`  FAIL ${name}${detail === undefined ? "" : ` -> ${detail}`}`)
}
const equal = (name, actual, expected) =>
  check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)

/* -------------------------------------------------------------- workspace -- */

function write(file, contents) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents, "utf8")
}

write(
  join(workspace, "node_modules/solid-js/package.json"),
  JSON.stringify({ name: "solid-js", version: "0.0.0", type: "module", main: "./index.js" }, null, 2),
)
write(
  join(workspace, "node_modules/solid-js/index.js"),
  "export const createSignal = (initial) => {\n" +
    "  let value = typeof initial === 'function' ? initial() : initial\n" +
    "  return [() => value, (next) => (value = next)]\n" +
    "}\n" +
    "export const onCleanup = () => {}\n" +
    "export const createMemo = (fn) => fn\n",
)
write(
  join(workspace, "node_modules/@opentui/solid/package.json"),
  JSON.stringify(
    { name: "@opentui/solid", version: "0.0.0", type: "module", exports: { "./jsx-runtime": "./jsx-runtime.js" } },
    null,
    2,
  ),
)
write(
  join(workspace, "node_modules/@opentui/solid/jsx-runtime.js"),
  "export const Fragment = Symbol('Fragment')\n" +
    "export const jsx = (type, props) => ({ type, props })\n" +
    "export const jsxs = (type, props) => ({ type, props })\n",
)

cpSync(join(packageRoot, "src/shared.js"), join(workspace, "shared.js"))

// esbuild is fetched through npx. On Windows the launcher is a .cmd, so the command is
// assembled as a single shell string (passing an args array together with shell:true is
// deprecated in node).
const npx = process.platform === "win32" ? "npx.cmd" : "npx"
const esbuildCommand = [
  npx,
  "--yes",
  "esbuild@0.24.0",
  `"${join(packageRoot, "src/tui.tsx")}"`,
  "--jsx=automatic",
  "--jsx-import-source=@opentui/solid",
  `"--outfile=${join(workspace, "tui.mjs")}"`,
].join(" ")

const build = spawnSync(esbuildCommand, { stdio: "inherit", shell: true })
if (build.status !== 0) {
  console.error("esbuild failed - is npx available?")
  process.exit(1)
}

/* --------------------------------------------------------------- fixtures -- */

const configHome = join(workspace, "config-home")
const projectDir = join(workspace, "project")
mkdirSync(join(configHome, "opencode"), { recursive: true })
mkdirSync(projectDir, { recursive: true })
process.env.XDG_CONFIG_HOME = configHome

const globalConfigFile = join(configHome, "opencode", "easycontinue.json")
const setConfig = (value) => writeFileSync(globalConfigFile, JSON.stringify(value, null, 2) + "\n", "utf8")
const readEnabled = () => JSON.parse(readFileSync(globalConfigFile, "utf8")).enabled
setConfig({ enabled: false })

const plugin = (await import(pathToFileURL(join(workspace, "tui.mjs")).href)).default

/** Collect every string rendered in a stubbed JSX tree (jsx() returns a descriptor, so invoke components). */
function textOf(node) {
  if (typeof node === "string") return node
  if (typeof node === "number") return String(node)
  if (typeof node === "function") return textOf(node({}))
  if (!node || typeof node !== "object") return ""
  if (typeof node.type === "function") return textOf(node.type(node.props ?? {}))
  const children = node.props?.children
  if (Array.isArray(children)) return children.map(textOf).join(" ")
  return textOf(children)
}

function makeApi(options = {}) {
  const captured = { slots: [], commands: [], events: [], toasts: [], prompts: [], logs: [] }
  const api = {
    app: { version: "1.18.35" },
    state: {
      path: { directory: projectDir, worktree: projectDir, config: join(configHome, "opencode") },
      // Stands in for the TUI's synced transcript, which the indicator reads the budget from.
      session: { messages: () => options.transcript ?? [] },
      part: (messageID) => (options.parts ?? {})[messageID] ?? [],
    },
    theme: { current: { success: "SUCCESS", text: "TEXT", textMuted: "MUTED" } },
    route: { current: options.route ?? { name: "session", params: { sessionID: "ses_1" } } },
    ui: { toast: (input) => captured.toasts.push(input) },
    event: { on: (type, handler) => captured.events.push({ type, handler }) },
    slots: { register: (slotPlugin) => captured.slots.push(slotPlugin) },
    keymap: { registerLayer: (layer) => captured.commands.push(...(layer.commands ?? [])) },
    // Deliberately absent: the plugin must not depend on the deprecated api.command shim.
    command: undefined,
    client: {
      app: { log: async (input) => captured.logs.push(input) },
      session: {
        messages: async () => ({ data: options.messages ?? [] }),
        status: async () => ({ data: options.status ?? {} }),
        prompt: async (payload) => captured.prompts.push(payload),
      },
    },
  }
  return { api, captured }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

/** The toggle command, addressed by name so a registration reorder cannot silently break tests. */
const toggleCommand = (captured) => captured.commands.find((item) => item.name === "easy-continue.toggle")
const turn = [
  { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "hi" }] },
  { info: { id: "a1", role: "assistant", agent: "build" }, parts: [{ type: "text", text: "done" }] },
]

/* ------------------------------------------------------------ assertions -- */

console.log("\ntui: module shape")
check("default export is an object", typeof plugin === "object" && plugin !== null)
equal("id", plugin.id, "easy-continue")
check("exports tui() as a function", typeof plugin.tui === "function")
check("does not also export server()", plugin.server === undefined)

console.log("\ntui: registration")
{
  setConfig({ enabled: false })
  const { api, captured } = makeApi()
  await plugin.tui(api)

  equal("registers exactly one slot plugin", captured.slots.length, 1)
  const slotPlugin = captured.slots[0]
  check("slot plugin declares slots", Boolean(slotPlugin?.slots))
  check("slot plugin targets app_bottom", typeof slotPlugin?.slots?.app_bottom === "function")
  check("slot plugin is ordered", typeof slotPlugin?.order === "number")

  equal("registers both commands", captured.commands.length, 2)
  const command = captured.commands.find((item) => item.name === "easy-continue.toggle")
  const editCommand = captured.commands.find((item) => item.name === "easy-continue.edit-config")
  check("toggle command is registered", Boolean(command))
  check("edit-config command is registered", Boolean(editCommand))

  equal("command lives in the palette namespace", command.namespace, "palette")
  equal("slash name", command.slashName, "easycontinue")
  equal("slash aliases", JSON.stringify(command.slashAliases), '["ec","auto-continue","autocontinue","ac"]')
  equal("command category", command.category, "EasyContinue")
  check("command title is branded", String(command.title).startsWith("EasyContinue"), command.title)
  check("command has a run handler", typeof command.run === "function")

  equal("edit command namespace", editCommand.namespace, "palette")
  equal("edit slash name", editCommand.slashName, "editeasycontinueconfig")
  equal("edit slash aliases", JSON.stringify(editCommand.slashAliases), '["ecconfig"]')
  equal("edit command category", editCommand.category, "EasyContinue")
  check("edit command has a run handler", typeof editCommand.run === "function")

  const slashNames = captured.commands.map((item) => item.slashName)
  check(
    "no command is named after the old plugin",
    !slashNames.some((name) => String(name).toLowerCase().includes("auto")),
    JSON.stringify(slashNames),
  )
  check(
    "every slash name is lowercase",
    slashNames.every((name) => String(name) === String(name).toLowerCase()),
    JSON.stringify(slashNames),
  )
  const aliasNames = captured.commands.flatMap((item) => item.slashAliases ?? [])
  check(
    "every slash alias is lowercase",
    aliasNames.every((name) => String(name) === String(name).toLowerCase()),
    JSON.stringify(aliasNames),
  )

  equal("subscribes to session.idle", captured.events[0]?.type, "session.idle")
  check(
    "logs a tui-ready line so installs are verifiable",
    captured.logs.some((entry) => String(entry?.body?.message).includes("tui ready")),
  )

  const off = textOf(slotPlugin.slots.app_bottom())
  check("indicator is branded", off.includes("EasyContinue"), off)
  check("indicator shows the off state", off.includes("OFF"), off)
  check("indicator advertises the slash command", off.includes("/easycontinue"), off)

  command.run()
  await settle()
  equal("toggle persisted to disk", readEnabled(), true)
  equal("toggle showed one toast", captured.toasts.length, 1)
  equal("toast variant", captured.toasts[0].variant, "success")
  check("toast names the file", String(captured.toasts[0].message).includes("easycontinue.json"))

  const on = textOf(slotPlugin.slots.app_bottom())
  check("indicator flips to on", on.includes("EasyContinue") && on.includes("ON"), on)
  check("indicator shows the active settings", on.includes("continue"), on)

  command.run()
  await settle()
  equal("toggle off persisted", readEnabled(), false)
  equal("second toast", captured.toasts[1].variant, "warning")
  check("indicator flips back off", textOf(slotPlugin.slots.app_bottom()).includes("OFF"))
}

console.log("\ntui: indicator contents")
{
  const message = "Continue. Do not stop until all open tasks are complete."
  setConfig({ enabled: true, max_consecutive: 5, message })
  const { api, captured } = makeApi({
    transcript: [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "u2", role: "user" },
      { id: "a2", role: "assistant" },
    ],
    parts: {
      u1: [{ type: "text", text: "please start" }],
      a1: [{ type: "text", text: "working" }],
      u2: [{ type: "text", text: message }],
      a2: [{ type: "text", text: "still working" }],
    },
  })
  await plugin.tui(api)
  const line = textOf(captured.slots[0].slots.app_bottom())

  check("the message is truncated to fit", line.includes("Continue. Do n…"), line)
  check("the rest of the message is not shown", !line.includes("all open tasks"), line)
  // A restart starts a new burst, so the continuation already in the transcript is ignored.
  check("a restart resets the budget", line.includes("5/5 left"), line)
  check("the cooldown is still shown", line.includes("10s"), line)
}

console.log("\ntui: indicator counts continuations after the restart baseline")
{
  const message = "Continue. Do not stop until all open tasks are complete."
  setConfig({ enabled: true, max_consecutive: 5, message })
  const transcript = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant" },
    { id: "u2", role: "user" },
    { id: "a2", role: "assistant" },
  ]
  const parts = {
    u1: [{ type: "text", text: "please start" }],
    a1: [{ type: "text", text: "working" }],
    u2: [{ type: "text", text: message }],
    a2: [{ type: "text", text: "still working" }],
  }
  const { api, captured } = makeApi({ transcript, parts })
  await plugin.tui(api)
  const slotPlugin = captured.slots[0]

  const first = textOf(slotPlugin.slots.app_bottom())
  check("the restart baseline ignores the old continuation", first.includes("5/5 left"), first)

  transcript.push({ id: "u3", role: "user" }, { id: "a3", role: "assistant" })
  parts.u3 = [{ type: "text", text: message }]
  parts.a3 = [{ type: "text", text: "still working" }]
  const second = textOf(slotPlugin.slots.app_bottom())
  check("a continuation after the baseline counts", second.includes("4/5 left"), second)
}

console.log("\ntui: indicator falls back to the cap with no current session")
{
  setConfig({ enabled: true, max_consecutive: 5 })
  const { api, captured } = makeApi({ route: { name: "home" } })
  await plugin.tui(api)
  const line = textOf(captured.slots[0].slots.app_bottom())

  check("shows the configured cap", line.includes("5 max"), line)
  check("does not invent a remaining count", !line.includes("left"), line)
}

console.log("\ntui: kick-on-enable")
{
  setConfig({ enabled: false })
  const { api, captured } = makeApi({ messages: turn })
  await plugin.tui(api)
  toggleCommand(captured).run()
  await settle()
  equal("kicks the idle session once", captured.prompts.length, 1)
  equal("kick uses the configured text", captured.prompts[0]?.body?.parts?.[0]?.text, "continue")
  equal("kick uses the v2 session path shape", captured.prompts[0]?.path?.sessionID, "ses_1")
  equal("kick carries the agent forward", captured.prompts[0]?.body?.agent, "build")
}

console.log("\ntui: kick is skipped when it should not fire")
{
  setConfig({ enabled: false })
  const busy = makeApi({ messages: turn, status: { ses_1: { type: "busy" } } })
  await plugin.tui(busy.api)
  busy.captured.commands.length && toggleCommand(busy.captured).run()
  await settle()
  equal("no kick while the session is busy", busy.captured.prompts.length, 0)
  equal("but the toggle still persisted", readEnabled(), true)

  setConfig({ enabled: false })
  const home = makeApi({ messages: turn, route: { name: "home" } })
  await plugin.tui(home.api)
  home.captured.commands.length && toggleCommand(home.captured).run()
  await settle()
  equal("no kick from the home screen", home.captured.prompts.length, 0)
}

console.log("\ntui: re-enabling resets the burst counter")
{
  setConfig({ enabled: false, max_consecutive: 1 })
  const exhausted = makeApi({
    messages: [
      { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "continue" }] },
      { info: { id: "a1", role: "assistant" }, parts: [{ type: "text", text: "done" }] },
    ],
  })
  await plugin.tui(exhausted.api)
  exhausted.captured.commands.length && toggleCommand(exhausted.captured).run()
  await settle()
  equal("re-enabling kicks past the old max_consecutive", exhausted.captured.prompts.length, 1)
}

console.log("\ntui: external edits are picked up on session.idle")
{
  setConfig({ enabled: false })
  const { api, captured } = makeApi()
  await plugin.tui(api)
  const slotPlugin = captured.slots[0]
  check("starts off", textOf(slotPlugin.slots.app_bottom()).includes("OFF"))

  setConfig({ enabled: true })
  captured.events[0].handler()
  check("picks up the external change", textOf(slotPlugin.slots.app_bottom()).includes("ON"))
}

/* ----------------------------------------------------------------- wrap up -- */

rmSync(workspace, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exit(1)
}
console.log("all good")
