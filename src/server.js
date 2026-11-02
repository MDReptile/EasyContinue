/**
 * EasyContinue - server entrypoint.
 *
 * Watches `session.idle` and injects a continuation message so long multi-step tasks keep
 * moving without the user having to type "continue" over and over.
 *
 * Also watches `chat.message`, so a real message from the user cancels any deferred continuation
 * and restarts the cooldown rather than having a "continue" land next to it.
 *
 * Exported as `default { id, server }` because opencode resolves a plugin package's
 * `exports["./server"]` entrypoint for the server runtime (see packages/opencode/src/plugin/shared.ts).
 */
import {
  PLUGIN_ID,
  PLUGIN_VERSION,
  effectiveCooldown,
  evaluateContinue,
  isIdleStatus,
  loadConfig,
  messageText,
  newestMessageID,
  unwrap,
} from "./shared.js"

const id = PLUGIN_ID

/** Forget per-session bookkeeping after this much inactivity. */
const STALE_MS = 60 * 60 * 1000

/**
 * How long an injected continuation is still recognisable as ours when it comes back through the
 * `chat.message` hook. Bounded so a message we never see come back cannot swallow real input later.
 */
const OWN_MESSAGE_WINDOW_MS = 10 * 1000

export const server = async (ctx) => {
  const directory = ctx.directory
  /** @type {Map<string, {lastInjectedAt: number, lastConsecutive: number, lastAssistantMessageID: string|undefined, lastInjectedText: string|undefined, lastInjectedTextUntil: number, inFlight: boolean, aborted: boolean, timer: any, touchedAt: number, baselineMessageID: string|undefined, initialized: boolean, lastEnabled: boolean|undefined, resetPending: boolean}>} */
  const states = new Map()

  /**
   * opencode v1 events carry `properties`; v2 events carry `data`. Reading both keeps the
   * plugin working across the 1.x/2.x event shape change.
   */
  function eventData(event) {
    return event?.properties ?? event?.data ?? {}
  }

  async function writeLog(level, message, extra) {
    try {
      await ctx.client?.app?.log?.({ body: { service: id, level, message, extra } })
    } catch {
      // Logging must never break the plugin.
    }
  }

  function stateFor(sessionID) {
    let state = states.get(sessionID)
    if (!state) {
      state = {
        lastInjectedAt: 0,
        lastConsecutive: 0,
        lastAssistantMessageID: undefined,
        lastInjectedText: undefined,
        lastInjectedTextUntil: 0,
        inFlight: false,
        aborted: false,
        timer: undefined,
        touchedAt: Date.now(),
        // Where the current burst starts. Set on first sight (so a restart resets the count)
        // and on a disabled -> enabled transition (so re-enabling resets it too).
        baselineMessageID: undefined,
        initialized: false,
        lastEnabled: undefined,
        resetPending: false,
        // Last reset_nonce seen. A bumped nonce means the plugin was switched on, so the
        // burst resets even when no session.idle fired while it was disabled.
        lastNonce: 0,
      }
      states.set(sessionID, state)
    }
    return state
  }

  function clearTimer(state) {
    if (state?.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  function dropSession(sessionID) {
    const state = states.get(sessionID)
    if (!state) return
    clearTimer(state)
    states.delete(sessionID)
  }

  function sweep() {
    const now = Date.now()
    for (const [sessionID, state] of states) {
      if (now - state.touchedAt < STALE_MS) continue
      dropSession(sessionID)
    }
  }

  async function fetchMessages(sessionID) {
    try {
      const data = unwrap(
        await ctx.client.session.messages({ path: { id: sessionID }, query: { directory } }),
      )
      return Array.isArray(data) ? data : []
    } catch {
      return null
    }
  }

  async function isSubagent(sessionID) {
    try {
      const info = unwrap(await ctx.client.session.get({ path: { id: sessionID }, query: { directory } }))
      return Boolean(info?.parentID)
    } catch {
      return false
    }
  }

  /** Fail closed: if the status cannot be read we must not risk a double injection. */
  async function sessionIsIdle(sessionID) {
    try {
      const map = unwrap(await ctx.client.session.status({ query: { directory } }))
      return isIdleStatus(map ?? {}, sessionID)
    } catch {
      return false
    }
  }

  async function sendContinuation(sessionID, config, decision) {
    const payload = {
      path: { id: sessionID },
      body: {
        ...(decision.agent ? { agent: decision.agent } : {}),
        ...(decision.model ? { model: decision.model } : {}),
        parts: [{ type: "text", text: config.message }],
      },
      query: { directory },
    }

    if (typeof ctx.client.session.promptAsync === "function") {
      await ctx.client.session.promptAsync(payload)
      return
    }
    await ctx.client.session.prompt(payload)
  }

  /** Re-reads the config, re-checks every guard, then injects once. */
  async function inject(sessionID, trigger) {
    const state = stateFor(sessionID)
    if (state.inFlight) return false

    const { config } = loadConfig(directory)
    if (!config.enabled) return false

    if (config.skip_subagents && (await isSubagent(sessionID))) {
      if (config.log) await writeLog("debug", "skipped: subagent session", { sessionID, trigger })
      return false
    }

    const messages = await fetchMessages(sessionID)
    if (!messages) return false

    // A fresh server process (restart) or a disabled -> enabled transition starts a new burst:
    // continuations already in the transcript must not count against max_consecutive. The
    // already-continued guard must also clear, or it would block the first continuation.
    if (!state.initialized || state.resetPending) {
      state.baselineMessageID = newestMessageID(messages)
      state.initialized = true
      state.resetPending = false
      state.lastConsecutive = 0
      state.lastAssistantMessageID = undefined
    }

    const decision = evaluateContinue(messages, config, {
      lastAssistantMessageID: state.lastAssistantMessageID,
      baselineMessageID: state.baselineMessageID,
    })
    if (!decision.ok) {
      if (config.log && decision.reason === "max-consecutive") {
        await writeLog("info", `stopped after ${decision.consecutive} consecutive continuations`, {
          sessionID,
        })
      }
      return false
    }

    // The cooldown may have deferred us; the session could be busy again by now.
    if (!(await sessionIsIdle(sessionID))) return false

    state.inFlight = true
    try {
      await sendContinuation(sessionID, config, decision)
      state.lastAssistantMessageID = decision.messageID
      state.lastInjectedAt = Date.now()
      state.lastConsecutive = decision.consecutive + 1
      // Remembered so the `chat.message` hook can tell our own injection apart from real input.
      state.lastInjectedText = config.message.trim()
      state.lastInjectedTextUntil = Date.now() + OWN_MESSAGE_WINDOW_MS
      state.touchedAt = Date.now()

      if (config.log) {
        await writeLog("info", `continuation #${decision.consecutive + 1} (${trigger})`, {
          sessionID,
          agent: decision.agent,
          model: decision.model,
        })
      }
      return true
    } catch (error) {
      if (config.log) {
        await writeLog("error", "failed to inject continuation", { sessionID, error: String(error) })
      }
      return false
    } finally {
      state.inFlight = false
    }
  }

  async function handleIdle(sessionID) {
    const state = stateFor(sessionID)
    state.touchedAt = Date.now()
    clearTimer(state)

    // The user pressed Escape. Suppress the idle that follows the abort once; a real user
    // message clears the flag, so the next genuine idle can continue normally.
    if (state.aborted) {
      state.aborted = false
      return
    }

    const { config, reset_nonce } = loadConfig(directory)
    const wasEnabled = state.lastEnabled
    state.lastEnabled = config.enabled

    if (!config.enabled) return

    // Switching the plugin back on starts a new burst. The nonce catches a re-enable even when
    // no session.idle fired while it was disabled (so wasEnabled never became false); the
    // wasEnabled check covers the case where it did. Either way, forget the previous burst's
    // backoff and the already-continued guard so the first continuation fires at once.
    if (wasEnabled === false || reset_nonce !== state.lastNonce) {
      state.lastNonce = reset_nonce
      state.resetPending = true
      state.lastConsecutive = 0
      state.lastInjectedAt = 0
      state.lastAssistantMessageID = undefined
    }

    // Backoff is based on how many continuations the previous burst already used.
    const cooldown = effectiveCooldown(config, state.lastConsecutive)
    const elapsed = Date.now() - state.lastInjectedAt
    if (state.lastInjectedAt && elapsed < cooldown) {
      state.timer = setTimeout(() => {
        state.timer = undefined
        inject(sessionID, "cooldown-elapsed").catch(() => {})
      }, cooldown - elapsed)
      return
    }

    await inject(sessionID, "idle")
  }

  /**
   * A message from the user ends the current burst: cancel any deferred continuation and restart
   * the cooldown clock, so a "continue" can never land alongside something the user just sent.
   *
   * Our own injected continuation also arrives here as a user message, so it is recognised by its
   * text (within a short window) and skipped. Without that, every injection would immediately
   * reset `lastConsecutive`, which would stop the backoff from ever growing.
   */
  async function onUserMessage(input, output) {
    try {
      const sessionID = input?.sessionID
      if (typeof sessionID !== "string" || !sessionID) return

      const state = states.get(sessionID)
      if (!state) return

      const own =
        Boolean(state.lastInjectedText) &&
        Date.now() <= state.lastInjectedTextUntil &&
        messageText({ parts: output?.parts }) === state.lastInjectedText

      if (own) {
        state.lastInjectedText = undefined
        state.lastInjectedTextUntil = 0
        return
      }

      clearTimer(state)
      state.lastInjectedAt = Date.now()
      state.lastConsecutive = 0
      state.lastInjectedText = undefined
      state.lastInjectedTextUntil = 0
      state.aborted = false
      state.touchedAt = Date.now()
    } catch {
      // A hook must never throw back into opencode.
    }
  }

  async function onEvent({ event }) {
    if (!event || typeof event !== "object") return

    if (event.type === "session.deleted") {
      const data = eventData(event)
      const sessionID = data.info?.id ?? data.sessionID
      if (typeof sessionID === "string") dropSession(sessionID)
      return
    }

    if (event.type === "session.error") {
      const data = eventData(event)
      const sessionID = data.sessionID
      if (typeof sessionID === "string") {
        const state = stateFor(sessionID)
        clearTimer(state)
        // Escape aborts the running turn. Remember it so the idle that follows does not
        // immediately inject a "continue" and override the user's interruption.
        if (data.error?.name === "MessageAbortedError") {
          state.aborted = true
          state.touchedAt = Date.now()
        }
      }
      return
    }

    if (event.type !== "session.idle") return

    const sessionID = eventData(event).sessionID
    if (typeof sessionID !== "string" || !sessionID) return

    sweep()
    try {
      await handleIdle(sessionID)
    } catch {
      // An event handler must never throw back into opencode.
    }
  }

  // One line at startup so an install can be verified from the opencode log.
  await writeLog("info", `server ready (v${PLUGIN_VERSION}, enabled=${loadConfig(directory).config.enabled})`)

  // opencode does not emit session.idle for sessions that were already idle before the server
  // (re)started, so a restart would otherwise leave them stalled forever. Kick them once here.
  async function kickIdleSessions() {
    try {
      if (typeof ctx.client.session.list === "function") {
        const list = unwrap(await ctx.client.session.list({ query: { directory } }))
        if (Array.isArray(list)) {
          for (const session of list) {
            const sessionID = session?.id
            if (typeof sessionID === "string" && sessionID) {
              handleIdle(sessionID).catch(() => {})
            }
          }
        }
        return
      }
    } catch {
      // Fall through to the status map.
    }
    try {
      const map = unwrap(await ctx.client.session.status({ query: { directory } })) ?? {}
      for (const [sessionID, status] of Object.entries(map)) {
        if (status?.type === "idle") {
          handleIdle(sessionID).catch(() => {})
        }
      }
    } catch {
      // Best effort; the next genuine idle will pick the session up.
    }
  }
  void kickIdleSessions()

  return {
    event: onEvent,
    "chat.message": onUserMessage,
    async dispose() {
      for (const state of states.values()) clearTimer(state)
      states.clear()
    },
  }
}

export default { id, server }
