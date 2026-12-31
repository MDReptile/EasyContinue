#!/usr/bin/env node
/**
 * EasyContinue - TUI smoke test.
 *
 *   node test/tui-smoke.mjs
 *
 * src/tui.tsx is JSX, so plain node cannot import it. This script builds a throwaway
 * workspace, transpiles the real plugin with esbuild (fetched via npx), stubs
 * `solid-js` and `@opentui/solid/jsx-runtime`, and then drives the genuine plugin code:
 * slot registration, slash command registration, toggling, and the status indicator.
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

/** Queue-backed async iterable standing in for the 2.x `client.event.subscribe` stream. */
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

function makeApi(options = {}) {
  const captured = { slotClaims: [], layers: [], layerSpecs: [], commands: [], toasts: [], prompts: [], logs: [], subscribeSpec: null }
  const events = makeEvents()
  const api = {
    options: {},
    location: { directory: projectDir },
    app: { version: "2.3.0", channel: "latest" },
    theme: { hue: { green: { 200: "GREEN" } }, text: { base: "TEXT", muted: "MUTED" } },
    themeMode: () => "dark",
    data: {
      session: {
        // null/undefined means idle in the synced store; "running" means busy.
        status: (sessionID) => options.statuses?.[sessionID],
        get: (sessionID) => ({ id: sessionID }),
      },
    },
    ui: {
      toast: { show: (spec) => captured.toasts.push(spec) },
      router: { current: () => options.route ?? { type: "session", sessionID: "ses_1" } },
      slot: (claim) => captured.slotClaims.push(claim),
    },
    // Mirrors the real host: keymap.layer receives a factory (the host untracks and calls it),
    // and createLayer re-evaluates it, so a plain spec object must be rejected here.
    keymap: {
      layer: (layer) => {
        captured.layers.push(layer)
        const spec = typeof layer === "function" ? layer() : layer
        captured.layerSpecs.push(spec)
        captured.commands.push(...(spec.commands ?? []))
      },
    },
    storage: { store: () => ({}), memory: () => ({}) },
    client: {
      app: { log: async (input) => captured.logs.push(input) },
      event: {
        subscribe: (spec) => {
          captured.subscribeSpec = spec
          return events.stream
        },
      },
      session: {
        context: async () => options.messages ?? [],
        prompt: async (payload) => {
          captured.prompts.push(payload)
          // Mirror the strict 2.x contract: the payload must carry a flat `text`;
          // anything else gets rejected like the real API does.
          if (typeof payload?.text !== "string") throw new Error('Missing key at ["text"]')
          return { data: {} }
        },
      },
    },
  }
  return { api, captured, events }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

/** The toggle command, addressed by id so a registration reorder cannot silently break tests. */
const toggleCommand = (captured) => captured.commands.find((item) => item.id === "easy-continue.toggle")
const renderSlot = (captured) => textOf(captured.slotClaims[0]?.render?.())
const turn = [
  { id: "u1", type: "user", text: "hi", time: { created: 1 } },
  { id: "a1", type: "assistant", agent: "build", content: [{ type: "text", text: "done" }], time: { created: 2 } },
]

/* ------------------------------------------------------------ assertions -- */

console.log("\ntui: module shape")
check("default export is an object", typeof plugin === "object" && plugin !== null)
equal("id", plugin.id, "easy-continue")
check("exports setup() as a function", typeof plugin.setup === "function")
check("does not carry the v1 tui()/server() keys", plugin.tui === undefined && plugin.server === undefined)

console.log("\ntui: registration")
{
  setConfig({ enabled: false })
  const { api, captured } = makeApi()
  const dispose = await plugin.setup(api)

  equal("registers exactly one slot claim", captured.slotClaims.length, 1)
  const claim = captured.slotClaims[0]
  equal("slot claim appends to prompt.footer.status", claim.append, "prompt.footer.status")
  check("slot claim has a render function", typeof claim.render === "function")
  check(
    "slot claim carries no other placement key",
    !("prepend" in claim) && !("before" in claim) && !("after" in claim) && !("replace" in claim),
  )

  equal("registers both commands", captured.commands.length, 2)
  equal("layer is registered as a factory function", typeof captured.layers[0], "function")
  equal("layer runs in global mode", captured.layerSpecs[0]?.mode, "global")
  const command = captured.commands.find((item) => item.id === "easy-continue.toggle")
  const editCommand = captured.commands.find((item) => item.id === "easy-continue.edit-config")
  check("toggle command is registered", Boolean(command))
  check("edit-config command is registered", Boolean(editCommand))

  equal("command is in the palette", command.palette, true)
  equal("slash name", command.slash?.name, "easycontinue")
  equal("slash aliases", JSON.stringify(command.slash?.aliases), '["ec","auto-continue","autocontinue","ac"]')
  equal("command group", command.group, "EasyContinue")
  check("command title is branded", String(command.title).startsWith("EasyContinue"), command.title)
  check("command has a run handler", typeof command.run === "function")

  equal("edit command palette", editCommand.palette, true)
  equal("edit slash name", editCommand.slash?.name, "editeasycontinueconfig")
  equal("edit slash aliases", JSON.stringify(editCommand.slash?.aliases), '["ecconfig"]')
  equal("edit command group", editCommand.group, "EasyContinue")
  check("edit command has a run handler", typeof editCommand.run === "function")

  const slashNames = captured.commands.map((item) => item.slash?.name)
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
  const aliasNames = captured.commands.flatMap((item) => item.slash?.aliases ?? [])
  check(
    "every slash alias is lowercase",
    aliasNames.every((name) => String(name) === String(name).toLowerCase()),
    JSON.stringify(aliasNames),
  )

  check(
    "subscribes to v2 session lifecycle events",
    (captured.subscribeSpec?.types ?? []).includes("session.execution.succeeded"),
  )
  check(
    "logs a tui-ready line so installs are verifiable",
    captured.logs.some((entry) => String(entry?.message).includes("tui ready")),
  )

  const off = renderSlot(captured)
  check("indicator is branded with the short label", off.includes("○ EC OFF"), off)
  check("indicator advertises the shortest slash alias", off.includes("/ec to enable"), off)

  command.run()
  await settle()
  equal("toggle persisted to disk", readEnabled(), true)
  equal("toggle showed one toast", captured.toasts.length, 1)
  equal("toast variant", captured.toasts[0].variant, "success")
  check(
    "toast says the burst waits for the user's next message",
    String(captured.toasts[0].message).includes("your next message"),
    captured.toasts[0].message,
  )

  const on = renderSlot(captured)
  check("indicator flips to on", on.includes("● EC ON"), on)
  check("indicator shows the active settings", on.includes("continue"), on)

  command.run()
  await settle()
  equal("toggle off persisted", readEnabled(), false)
  equal("second toast", captured.toasts[1].variant, "warning")
  check("indicator flips back off", renderSlot(captured).includes("OFF"))
  await dispose()
}

console.log("\ntui: indicator contents")
{
  const message = "Continue. Do not stop until all open tasks are complete."
  setConfig({ enabled: true, max_consecutive: 5, message })
  const { api, captured } = makeApi({
    messages: [
      { id: "u1", type: "user", text: "please start" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "working" }] },
      { id: "u2", type: "user", text: message },
      { id: "a2", type: "assistant", content: [{ type: "text", text: "still working" }] },
    ],
  })
  const dispose = await plugin.setup(api)
  await settle() // the usage count is fetched asynchronously
  const line = renderSlot(captured)

  check("the message is truncated to fit", line.includes("Continue. Do n…"), line)
  check("the rest of the message is not shown", !line.includes("all open tasks"), line)
  // A restart starts a new burst, so the continuation already in the transcript is ignored.
  check("a restart resets the budget", line.includes("5/5 left"), line)
  check("the cooldown is still shown", line.includes("10s"), line)
  await dispose()
}

console.log("\ntui: indicator counts continuations after the restart baseline")
{
  const message = "Continue. Do not stop until all open tasks are complete."
  setConfig({ enabled: true, max_consecutive: 5, message })
  const transcript = [
    { id: "u1", type: "user", text: "please start" },
    { id: "a1", type: "assistant", content: [{ type: "text", text: "working" }] },
    { id: "u2", type: "user", text: message },
    { id: "a2", type: "assistant", content: [{ type: "text", text: "still working" }] },
  ]
  const { api, captured, events } = makeApi({ messages: transcript })
  const dispose = await plugin.setup(api)
  await settle()

  const first = renderSlot(captured)
  check("the restart baseline ignores the old continuation", first.includes("5/5 left"), first)

  transcript.push(
    { id: "u3", type: "user", text: message },
    { id: "a3", type: "assistant", content: [{ type: "text", text: "still working" }] },
  )
  events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
  await settle()

  const second = renderSlot(captured)
  check("a continuation after the baseline counts", second.includes("4/5 left"), second)
  await dispose()
}

console.log("\ntui: indicator falls back to the cap with no current session")
{
  setConfig({ enabled: true, max_consecutive: 5 })
  const { api, captured } = makeApi({ route: { type: "home" } })
  const dispose = await plugin.setup(api)
  await settle()
  const line = renderSlot(captured)

  check("shows the configured cap", line.includes("5 max"), line)
  check("does not invent a remaining count", !line.includes("left"), line)
  await dispose()
}

console.log("\ntui: enabling does not speak for the user")
{
  setConfig({ enabled: false })
  const { api, captured } = makeApi({ messages: turn })
  const dispose = await plugin.setup(api)
  toggleCommand(captured).run()
  await settle()
  // The TUI must not inject: switching EasyContinue on next to an idle session has to wait for the
  // user's own message (the server half arms the burst from the prompt hook).
  equal("enabling sends nothing itself", captured.prompts.length, 0)
  await dispose()
}

console.log("\ntui: enabling never injects (busy session / home screen)")
{
  setConfig({ enabled: false })
  const busy = makeApi({ messages: turn, statuses: { ses_1: "running" } })
  const disposeBusy = await plugin.setup(busy.api)
  toggleCommand(busy.captured).run()
  await settle()
  equal("no injection while the session is busy", busy.captured.prompts.length, 0)
  equal("but the toggle still persisted", readEnabled(), true)
  await disposeBusy()

  setConfig({ enabled: false })
  const home = makeApi({ messages: turn, route: { type: "home" } })
  const disposeHome = await plugin.setup(home.api)
  toggleCommand(home.captured).run()
  await settle()
  equal("no injection from the home screen", home.captured.prompts.length, 0)
  await disposeHome()
}

console.log("\ntui: re-enabling resets the burst counter")
{
  setConfig({ enabled: false, max_consecutive: 1 })
  const exhausted = makeApi({
    messages: [
      { id: "u1", type: "user", text: "continue" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "done" }] },
    ],
  })
  const dispose = await plugin.setup(exhausted.api)
  toggleCommand(exhausted.captured).run()
  await settle()
  equal("re-enabling sends nothing from the TUI", exhausted.captured.prompts.length, 0)
  // The baseline is re-set on enable, so the indicator shows the full fresh budget rather than the
  // exhausted count of the previous burst.
  check(
    "re-enabling shows a fresh budget",
    textOf(exhausted.captured.slotClaims[0]?.render?.()).includes("1/1 left"),
    textOf(exhausted.captured.slotClaims[0]?.render?.()),
  )
  await dispose()
}

console.log("\ntui: external edits are picked up through the event stream")
{
  setConfig({ enabled: false })
  const { api, captured, events } = makeApi()
  const dispose = await plugin.setup(api)
  check("starts off", renderSlot(captured).includes("OFF"))

  setConfig({ enabled: true })
  events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
  await settle()
  check("picks up the external change", renderSlot(captured).includes("ON"))
  await dispose()
}

/* ----------------------------------------------------------------- wrap up -- */

rmSync(workspace, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exit(1)
}
console.log("all good")
