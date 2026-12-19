/** @jsxImportSource @opentui/solid */
/**
 * EasyContinue - TUI entrypoint (opencode 2.x plugin API).
 *
 * Adds the two things the original auto-continue plugin lacks:
 *   1. an `/easycontinue` slash command (aliases `/ec`, `/auto-continue`) to toggle it
 *   2. an `/editeasycontinueconfig` command that opens the config file in your OS editor
 *   3. a persistent status indicator appended to the `prompt.footer.status` slot
 *
 * Exported as `default { id, setup }` because opencode 2.x validates the TUI module's default
 * export against `{ id, effect } | { id, setup }` ("Invalid V2 TUI plugin module" otherwise).
 * `setup(api)` receives the 2.x TUI host: `api.ui.slot(...)`, `api.keymap.layer(...)`,
 * `api.client` (the v2 SDK client), `api.data` (the synced store), `api.theme`, etc.
 *
 * The server half (src/server.js) runs in a different process, so the toggle is persisted
 * to the same config file both halves read.
 */
import { createSignal } from "solid-js"
import {
  PLUGIN_ID,
  PLUGIN_VERSION,
  countTrailingContinues,
  describeConfig,
  ensureConfigFile,
  evaluateContinue,
  loadConfig,
  newestMessageID,
  sessionIsBusy,
  setEnabled,
  unwrap,
} from "./shared.js"

const id = PLUGIN_ID
const COMMAND_NAME = "easy-continue.toggle"
const SLASH_NAME = "easycontinue"
const SLASH_ALIASES = ["ec", "auto-continue", "autocontinue", "ac"]
const COMMAND_TITLE = "EasyContinue"
const COMMAND_DESC = "Turn automatic continuation on or off for idle sessions"
const EDIT_COMMAND_NAME = "easy-continue.edit-config"
const EDIT_SLASH_NAME = "editeasycontinueconfig"
const EDIT_SLASH_ALIASES = ["ecconfig"]
const EDIT_COMMAND_TITLE = "EasyContinue — edit config"
const EDIT_COMMAND_DESC = "Open the EasyContinue config file in your default editor"

/**
 * Events that change what the indicator shows (transcript tail, busy state, or config file).
 * The 2.x event bus renamed the v1 names; `session.idle`/`message.updated` never arrive.
 */
const PUMP_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.deleted",
]

export const setup = async (api) => {
  const projectDir = () => api.location?.directory ?? process.cwd()

  const [config, setConfig] = createSignal(loadConfig(projectDir()).config)

  /** How many continuations the currently-viewed session has already spent (undefined = unknown). */
  const [usage, setUsage] = createSignal(undefined)

  /**
   * Where each session's current burst starts. Set on first sight (so restarting opencode resets
   * the budget) and cleared when the plugin is switched back on (so re-enabling resets it too).
   */
  const baselines = new Map()

  const cleanups = []
  let disposed = false
  let usageSeq = 0

  function refresh() {
    setConfig(loadConfig(projectDir()).config)
  }

  function currentSessionID() {
    let current
    try {
      current = api.ui?.router?.current?.()
    } catch {
      return undefined
    }
    if (!current || current.type !== "session") return undefined
    return typeof current.sessionID === "string" && current.sessionID ? current.sessionID : undefined
  }

  /* ------------------------------------------------------------- indicator -- */

  /**
   * How many continuations the current session has already spent, counted from the live
   * transcript (`session.context` = everything after the last compaction; only the tail
   * matters). Fetched asynchronously and pushed into a signal so the slot re-renders.
   */
  function refreshUsage(sessionID = currentSessionID()) {
    if (disposed || typeof sessionID !== "string" || !sessionID) {
      setUsage(undefined)
      return
    }
    const seq = ++usageSeq
    void (async () => {
      try {
        const messages = unwrap(await api.client.session.context({ sessionID }))
        if (seq !== usageSeq || disposed) return
        if (!Array.isArray(messages)) return
        if (!baselines.has(sessionID) && messages.length) {
          baselines.set(sessionID, newestMessageID(messages))
        }
        setUsage(countTrailingContinues(messages, config().message, baselines.get(sessionID)))
      } catch {
        if (seq === usageSeq && !disposed) setUsage(undefined)
      }
    })()
  }

  function Indicator() {
    const theme = () => api.theme
    const on = () => config().enabled
    // Hue groups are shade-keyed objects (`hue.green[200]`); fall back to plain text colors so
    // an unusual theme can never render an undefined color.
    const onColor = () => theme().hue?.green?.[200] ?? theme().text.base
    const offColor = () => theme().text.muted
    return (
      // No width="100%" and shrinkable: the footer composes [native location label | plugin
      // claims] in one flex row, and a non-shrinking full-width box would squeeze the native
      // path label out of the bar. The variable-length tail truncates on narrow terminals.
      <box flexShrink={1} flexDirection="row" gap={1} paddingLeft={2} paddingRight={2}>
        <text flexShrink={0} fg={on() ? onColor() : offColor()}>{on() ? "●" : "○"}</text>
        <text flexShrink={0} fg={on() ? onColor() : offColor()}>EasyContinue</text>
        <text flexShrink={0} fg={on() ? theme().text.base : offColor()}>{on() ? "ON" : "OFF"}</text>
        <text flexShrink={0} fg={theme().text.muted}>v{PLUGIN_VERSION}</text>
        <text flexShrink={1} wrapMode="none" truncate fg={theme().text.muted}>
          {on() ? describeConfig(config(), usage()) : `/${SLASH_NAME} to enable`}
        </text>
      </box>
    )
  }

  // `prompt.footer.status` is the 2.x replacement for the v1 bottom-of-screen slot. The host
  // wants exactly one placement key; `append` mounts alongside the built-in status content.
  api.ui.slot({
    append: "prompt.footer.status",
    render: () => <Indicator />,
  })

  /* --------------------------------------------------------- event pump ---- */

  /**
   * The TUI has no local config watcher, so piggyback on the event stream: any session event
   * re-reads the config file (picks up external edits without polling) and refreshes the
   * current session's continuation count.
   */
  async function startEventPump() {
    try {
      const stream = await api.client?.event?.subscribe?.({ types: PUMP_EVENTS })
      if (!stream) return
      cleanups.push(() => {
        try {
          stream.return?.()
        } catch {
          // best effort
        }
      })
      for await (const event of stream) {
        if (disposed) break
        refresh()
        const sessionID = event?.data?.sessionID
        if (sessionID && sessionID === currentSessionID()) refreshUsage(sessionID)
      }
    } catch {
      // The indicator still refreshes on toggles; the pump is a convenience, not core.
    }
  }
  void startEventPump()
  refreshUsage()

  /* ---------------------------------------------------------------- toggle -- */

  function isBusy(sessionID) {
    try {
      const status = api.data?.session?.status?.(sessionID)
      if (status === undefined) return false
      return String(status) === "running"
    } catch {
      return false
    }
  }

  /**
   * When EasyContinue is switched on while the current session is already sitting idle,
   * nothing would happen until the next execution completes - so kick it once, using exactly
   * the same decision rules as the server half.
   */
  async function kickCurrentSession() {
    const sessionID = currentSessionID()
    if (!sessionID) return

    try {
      if (isBusy(sessionID)) return

      const messages = unwrap(await api.client.session.context({ sessionID }))
      if (!Array.isArray(messages)) return

      if (!baselines.has(sessionID)) {
        baselines.set(sessionID, newestMessageID(messages))
      }

      const decision = evaluateContinue(messages, config(), {
        baselineMessageID: baselines.get(sessionID),
      })
      if (!decision.ok) return

      // A 2.x session keeps its own agent/model, so the continuation is just the text.
      // The 2.x prompt payload is FLAT (`{ sessionID, text }`) - the REST endpoint declares
      // required ["text"] with additionalProperties false, and `api.client` talks to that
      // same API. Fall back to the nested shape for older hosts that wrapped it in `prompt`.
      try {
        await api.client.session.prompt({ sessionID, text: config().message })
      } catch {
        await api.client.session.prompt({ sessionID, prompt: { text: config().message } })
      }
    } catch {
      // Best effort only - the server half will pick the session up on the next idle.
    }
  }

  function toast(spec) {
    try {
      if (typeof api.ui?.toast?.show === "function") {
        api.ui.toast.show(spec)
      } else if (typeof api.ui?.toast === "function") {
        api.ui.toast(spec)
      }
    } catch {
      // Toasts are best effort.
    }
  }

  async function toggle() {
    const next = !config().enabled

    let file
    try {
      file = setEnabled(projectDir(), next)
    } catch (error) {
      toast({
        variant: "error",
        title: "EasyContinue",
        message: `Could not write the config file: ${String(error)}`,
      })
      return
    }

    refresh()
    refreshUsage()

    toast({
      variant: next ? "success" : "warning",
      title: "EasyContinue",
      message: next ? `Auto-continue enabled · ${file}` : "Auto-continue disabled",
      duration: 4000,
    })

    if (next) {
      // A fresh enable starts a new burst, so the transcript's existing continuations no longer
      // count against max_consecutive.
      baselines.clear()
      await kickCurrentSession()
      refreshUsage()
    }
  }

  /* ---------------------------------------------------------- edit config -- */

  /**
   * Opens the config file in the OS default editor. EasyContinue never edits the file from
   * inside the TUI - this is only a shortcut to the real file on disk, created first if missing.
   */
  async function openConfig() {
    let file
    try {
      file = ensureConfigFile(projectDir())
    } catch (error) {
      toast({
        variant: "error",
        title: "EasyContinue",
        message: `Could not create the config file: ${String(error)}`,
      })
      return
    }

    const reportFailure = (error) => {
      toast({
        variant: "error",
        title: "EasyContinue",
        message: `Could not open an editor: ${String(error)}`,
      })
    }

    try {
      // Imported lazily: failing to load a node builtin must not stop the plugin from loading.
      const { spawn } = await import("node:child_process")
      const platform = process.platform
      // `start` treats the first quoted argument as a window title, hence the empty string.
      const child =
        platform === "win32"
          ? spawn("cmd", ["/c", "start", "", file], { detached: true, stdio: "ignore" })
          : spawn(platform === "darwin" ? "open" : "xdg-open", [file], { detached: true, stdio: "ignore" })

      child.on("error", reportFailure)
      child.unref()
      toast({ variant: "info", title: "EasyContinue", message: `Opening ${file}`, duration: 4000 })
    } catch (error) {
      reportFailure(error)
    }
  }

  /* --------------------------------------------------------------- command -- */

  const runToggle = () => {
    void toggle()
  }

  const runEditConfig = () => {
    void openConfig()
  }

  // 2.x command spec: `id` plus the `palette` flag plus a `slash: { name, aliases }` block.
  // The v1 slash-name/slash-aliases/category keys no longer exist. The host untracks and re-evaluates
  // the layer, so it must be handed a function returning the spec, not the spec object itself.
  // `mode: "global"` is required: a modeless layer defaults to "base", which is only active when no
  // other mode is on the stack (modal dialogs, menus, the composer, and the autocomplete popup all
  // push one) - and while the layer is inactive the popup swallows Enter, so slash input does nothing.
  api.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: COMMAND_NAME,
        title: COMMAND_TITLE,
        description: COMMAND_DESC,
        group: "EasyContinue",
        palette: true,
        slash: { name: SLASH_NAME, aliases: SLASH_ALIASES },
        run: runToggle,
      },
      {
        id: EDIT_COMMAND_NAME,
        title: EDIT_COMMAND_TITLE,
        description: EDIT_COMMAND_DESC,
        group: "EasyContinue",
        palette: true,
        slash: { name: EDIT_SLASH_NAME, aliases: EDIT_SLASH_ALIASES },
        run: runEditConfig,
      },
    ],
  }))

  // One line so a half-installed plugin is easy to spot: the server half logs "server ready"
  // from opencode.json, this one comes from the TUI (cli.json). Best effort - the 2.x SDK may
  // not expose app.log at all.
  try {
    await api.client?.app?.log?.({
      service: id,
      level: "info",
      message: `tui ready (v${PLUGIN_VERSION}): /${SLASH_NAME} registered, prompt.footer.status slot mounted, enabled=${config().enabled}`,
    })
  } catch {
    // Logging is best effort and must never break plugin startup.
  }

  return async () => {
    disposed = true
    for (const cleanup of cleanups) {
      try {
        await cleanup()
      } catch {
        // best effort
      }
    }
  }
}

export default { id, setup }
