/** @jsxImportSource @opentui/solid */
/**
 * EasyContinue - TUI entrypoint.
 *
 * Adds the two things the original auto-continue plugin lacks:
 *   1. an `/easycontinue` slash command (aliases `/ec`, `/auto-continue`) to toggle it
 *   2. a persistent status line in the `app_bottom` host slot showing on/off state
 *
 * Exported as `default { id, tui }` because opencode resolves a plugin package's
 * `exports["./tui"]` entrypoint for the TUI runtime.
 *
 * The server half (src/server.js) runs in a different process, so the toggle is persisted
 * to the same config file both halves read.
 */
import { createSignal } from "solid-js"
import { describeConfig, evaluateContinue, isIdleStatus, loadConfig, setEnabled, unwrap } from "./shared.js"

const id = "easy-continue"
const COMMAND_NAME = "easy-continue.toggle"
const SLASH_NAME = "easycontinue"
const SLASH_ALIASES = ["ec", "auto-continue", "autocontinue", "ac"]
const COMMAND_TITLE = "EasyContinue — toggle auto-continue"
const COMMAND_DESC = "Enable or disable automatic continuation when a session goes idle"

export const tui = async (api) => {
  const projectDir = () => api.state.path?.directory || api.state.path?.worktree || process.cwd()

  const [config, setConfig] = createSignal(loadConfig(projectDir()).config)

  function refresh() {
    setConfig(loadConfig(projectDir()).config)
  }

  /* ------------------------------------------------------------- indicator -- */

  function Indicator() {
    const theme = () => api.theme.current
    const on = () => config().enabled
    return (
      <box width="100%" flexShrink={0} flexDirection="row" gap={1} paddingLeft={2} paddingRight={2}>
        <text fg={on() ? theme().success : theme().textMuted}>{on() ? "●" : "○"}</text>
        <text fg={on() ? theme().success : theme().textMuted}>EasyContinue</text>
        <text fg={on() ? theme().text : theme().textMuted}>{on() ? "ON" : "OFF"}</text>
        <text fg={theme().textMuted}>{on() ? describeConfig(config()) : `/${SLASH_NAME} to enable`}</text>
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
   * When auto-continue is switched on while the current session is already sitting idle,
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
      const messages = unwrap(await api.client.session.messages({ path: { sessionID }, query: { directory } }))
      if (!Array.isArray(messages)) return

      const status = unwrap(await api.client.session.status({ query: { directory } })) ?? {}
      if (!isIdleStatus(status, sessionID)) return

      const decision = evaluateContinue(messages, config())
      if (!decision.ok) return

      await api.client.session.prompt({
        path: { sessionID },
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

    if (next) await kickCurrentSession()
  }

  /* --------------------------------------------------------------- command -- */

  const runToggle = () => {
    void toggle()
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
    ],
  })

  // One line in the opencode log, so a half-installed plugin is easy to spot: the server half
  // logs "server ready" from opencode.json, this one comes from tui.json.
  try {
    await api.client?.app?.log?.({
      body: {
        service: id,
        level: "info",
        message: `tui ready: /${SLASH_NAME} registered, app_bottom slot mounted, enabled=${config().enabled}`,
      },
    })
  } catch {
    // Logging is best effort and must never break plugin startup.
  }
}

export default { id, tui }
