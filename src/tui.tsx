/** @jsxImportSource @opentui/solid */
/**
 * EasyContinue - TUI entrypoint.
 *
 * Adds the two things the original auto-continue plugin lacks:
 *   1. an `/easycontinue` slash command (aliases `/ec`, `/auto-continue`) to toggle it
 *   2. an `/editeasycontinueconfig` command that opens the config file in your OS editor
 *   3. a persistent status line in the `app_bottom` host slot showing on/off state
 *
 * Exported as `default { id, tui }` because opencode resolves a plugin package's
 * `exports["./tui"]` entrypoint for the TUI runtime.
 *
 * The server half (src/server.js) runs in a different process, so the toggle is persisted
 * to the same config file both halves read.
 */
import { createSignal } from "solid-js"
import {
  PLUGIN_VERSION,
  countTrailingContinues,
  describeConfig,
  ensureConfigFile,
  evaluateContinue,
  isIdleStatus,
  loadConfig,
  newestMessageID,
  setEnabled,
  unwrap,
} from "./shared.js"

const id = "easy-continue"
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

export const tui = async (api) => {
  const projectDir = () => api.state.path?.directory || api.state.path?.worktree || process.cwd()

  const [config, setConfig] = createSignal(loadConfig(projectDir()).config)

  /**
   * Where each session's current burst starts. Set on first sight (so restarting opencode resets
   * the budget) and cleared when the plugin is switched back on (so re-enabling resets it too).
   */
  const baselines = new Map()

  function refresh() {
    setConfig(loadConfig(projectDir()).config)
  }

  /* ------------------------------------------------------------- indicator -- */

  /**
   * How many continuations the current session has already spent.
   *
   * Measured from the TUI's own synced transcript rather than the server: the two processes share
   * no memory, and reading the local store avoids a request per render. Only the tail matters, so
   * this stays correct even if the store is not holding the whole session.
   *
   * Returns undefined when there is no current session to measure, and the indicator then falls back
   * to showing the configured cap on its own.
   */
  function sessionUsage() {
    const current = api.route.current
    if (!current || current.name !== "session") return undefined

    const sessionID = current.params?.sessionID
    if (typeof sessionID !== "string" || !sessionID) return undefined

    try {
      const messages = api.state.session?.messages?.(sessionID) ?? []
      const withParts = messages.map((info) => ({ info, parts: api.state.part?.(info.id) ?? [] }))
      if (!baselines.has(sessionID) && withParts.length) {
        baselines.set(sessionID, newestMessageID(withParts))
      }
      return countTrailingContinues(withParts, config().message, baselines.get(sessionID))
    } catch {
      return undefined
    }
  }

  function Indicator() {
    const theme = () => api.theme.current
    const on = () => config().enabled
    return (
      <box width="100%" flexShrink={0} flexDirection="row" gap={1} paddingLeft={2} paddingRight={2}>
        <text fg={on() ? theme().success : theme().textMuted}>{on() ? "●" : "○"}</text>
        <text fg={on() ? theme().success : theme().textMuted}>EasyContinue</text>
        <text fg={on() ? theme().text : theme().textMuted}>{on() ? "ON" : "OFF"}</text>
        <text fg={theme().textMuted}>v{PLUGIN_VERSION}</text>
        <text fg={theme().textMuted}>
          {on() ? describeConfig(config(), sessionUsage()) : `/${SLASH_NAME} to enable`}
        </text>
      </box>
    )
  }

  api.slots.register({
    order: 200,
    slots: {
      app_bottom: () => <Indicator />,
    },
  })

  // Pick up external edits to the config file without polling.
  api.event.on("session.idle", () => refresh())

  /* ---------------------------------------------------------------- toggle -- */

  /**
   * When EasyContinue is switched on while the current session is already sitting idle,
   * nothing would happen until the next idle event - so kick it once, using exactly the
   * same decision rules as the server half.
   */
  async function kickCurrentSession() {
    const current = api.route.current
    if (!current || current.name !== "session") return
    const sessionID = current.params?.sessionID
    if (typeof sessionID !== "string" || !sessionID) return

    try {
      const directory = projectDir()
      const messages = unwrap(await api.client.session.messages({ path: { id: sessionID }, query: { directory } }))
      if (!Array.isArray(messages)) return

      const status = unwrap(await api.client.session.status({ query: { directory } })) ?? {}
      if (!isIdleStatus(status, sessionID)) return

      if (!baselines.has(sessionID)) {
        baselines.set(sessionID, newestMessageID(messages))
      }

      const decision = evaluateContinue(messages, config(), {
        baselineMessageID: baselines.get(sessionID),
      })
      if (!decision.ok) return

      await api.client.session.prompt({
        path: { id: sessionID },
        query: { directory },
        body: {
          ...(decision.agent ? { agent: decision.agent } : {}),
          ...(decision.model ? { model: decision.model } : {}),
          parts: [{ type: "text", text: config().message }],
        },
      })
    } catch {
      // Best effort only - the server half will pick the session up on the next idle.
    }
  }

  async function toggle() {
    const next = !config().enabled

    let file
    try {
      file = setEnabled(projectDir(), next)
    } catch (error) {
      api.ui.toast({
        variant: "error",
        title: "EasyContinue",
        message: `Could not write the config file: ${String(error)}`,
      })
      return
    }

    refresh()

    api.ui.toast({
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
      api.ui.toast({
        variant: "error",
        title: "EasyContinue",
        message: `Could not create the config file: ${String(error)}`,
      })
      return
    }

    const reportFailure = (error) => {
      api.ui.toast({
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
      api.ui.toast({ variant: "info", title: "EasyContinue", message: `Opening ${file}`, duration: 4000 })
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

  api.keymap.registerLayer({
    commands: [
      {
        namespace: "palette",
        name: COMMAND_NAME,
        title: COMMAND_TITLE,
        desc: COMMAND_DESC,
        category: "EasyContinue",
        slashName: SLASH_NAME,
        slashAliases: SLASH_ALIASES,
        run: runToggle,
      },
      {
        namespace: "palette",
        name: EDIT_COMMAND_NAME,
        title: EDIT_COMMAND_TITLE,
        desc: EDIT_COMMAND_DESC,
        category: "EasyContinue",
        slashName: EDIT_SLASH_NAME,
        slashAliases: EDIT_SLASH_ALIASES,
        run: runEditConfig,
      },
    ],
  })

  // One line in the opencode log, so a half-installed plugin is easy to spot: the server half
  // logs "server ready" from opencode.json, this one comes from tui.json.
  try {
    await api.client?.app?.log?.({
      body: {
        service: id,
        level: "info",
        message: `tui ready (v${PLUGIN_VERSION}): /${SLASH_NAME} registered, app_bottom slot mounted, enabled=${config().enabled}`,
      },
    })
  } catch {
    // Logging is best effort and must never break plugin startup.
  }
}

export default { id, tui }
