/**
 * EasyContinue - server entrypoint (opencode 2.x plugin API).
 *
 * Watches `session.execution.succeeded` / `.failed` and injects a continuation prompt so long
 * multi-step tasks keep moving without the user having to type "continue" over and over.
 *
 * Also watches the `session.hook("prompt")` admission hook, so a real message from the user
 * cancels any deferred continuation and restarts the cooldown rather than having a "continue"
 * land next to it.
 *
 * Exported as `default { id, setup }` because opencode 2.x validates a plugin module's default
 * export against `{ id, effect } | { id, setup }` (PluginModule.LoadError otherwise). The promise
 * style `setup(context)` receives the v2 context: `ctx.session.*`, `ctx.event.subscribe(...)`,
 * `ctx.location`, etc. - there is no `ctx.client` SDK any more.
 *
 * opencode resolves a plugin package's `exports["./server"]` entrypoint for the server runtime.
 */
import {
  PLUGIN_ID,
  PLUGIN_VERSION,
  effectiveCooldown,
  evaluateContinue,
  loadConfig,
  messageEntry,
  newestMessageID,
  sessionIsBusy,
  unwrap,
} from "./shared.js"

const id = PLUGIN_ID

/** Forget per-session bookkeeping after this much inactivity. */
const STALE_MS = 60 * 60 * 1000

/**
 * How long an injected continuation is still recognisable as ours when it comes back through the
 * prompt admission hook. Bounded so a message we never see come back cannot swallow real input
 * later.
 */
const OWN_MESSAGE_WINDOW_MS = 10 * 1000

/**
 * The v2 event bus replaced the v1 lifecycle events:
 *   session.idle        -> session.execution.succeeded
 *   session.error/abort -> session.execution.interrupted
 * (v1 names never arrive on the 2.x bus, so do not subscribe to them.)
 */
const WATCH_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
]

export const setup = async (ctx) => {
  const directory = ctx.location?.directory ?? ctx.directory ?? process.cwd()
  /** @type {Map<string, {lastInjectedAt: number, lastConsecutive: number, lastAssistantMessageID: string|undefined, lastInjectedText: string|undefined, lastInjectedTextUntil: number, inFlight: boolean, aborted: boolean, busy: boolean, timer: any, touchedAt: number, baselineMessageID: string|undefined, initialized: boolean, lastEnabled: boolean|undefined, resetPending: boolean, lastNonce: number}>} */
  const states = new Map()
  const cleanups = []

  /**
   * v2 events carry `data`; the legacy `properties` shape is tolerated for older runtimes.
   */
  function eventData(event) {
    return event?.data ?? event?.properties ?? {}
  }

  async function writeLog(level, message, extra) {
    const entry = { service: id, level, message }
    if (extra) entry.extra = extra
    // The plugin context itself is a server client, so app.log lives directly on ctx.app (the
    // `ctx.client.app.log` form only exists on SDK-style clients). Try every shape before
    // giving up to the console; the server captures plugin stdout.
    for (const call of [ctx.app?.log, ctx.client?.app?.log]) {
      if (typeof call !== "function") continue
      try {
        await call(entry)
        return
      } catch {
        // try the next sink
      }
    }
    try {
      const line = `[${id}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}`
      if (level === "error") console.error(line)
      else console.info(line)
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
        busy: false,
        timer: undefined,
        touchedAt: Date.now(),
        // Where the current burst starts. Set on first sight (so a restart resets the count)
        // and on a disabled -> enabled transition (so re-enabling resets it too).
        baselineMessageID: undefined,
        initialized: false,
        lastEnabled: undefined,
        resetPending: false,
        // Last reset_nonce seen. A bumped nonce means the plugin was switched on, so the
        // burst resets even when no execution.succeeded fired while it was disabled.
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

  /**
   * The active transcript (everything after the last compaction). In 2.x this is
   * `session.context`; `session.messages` (the v1 transcript read) no longer exists.
   */
  async function fetchMessages(sessionID) {
    try {
      const data = unwrap(await ctx.session.context({ sessionID }))
      return Array.isArray(data) ? data : []
    } catch {
      return null
    }
  }

  async function isSubagent(sessionID) {
    try {
      const info = unwrap(await ctx.session.get({ sessionID }))
      return Boolean(info?.parentID)
    } catch {
      return false
    }
  }

  /**
   * A 2.x session keeps its own agent/model, so a continuation is just the text - no need to
   * replay the previous turn's agent or model the way v1's session.prompt required.
   *
   * NOTE: the plugin-context client takes the prompt FLAT (`{ sessionID, text }`), unlike the
   * REST/SDK shape (`{ sessionID, prompt: { text } }`). Sending the wrapped form to the plugin
   * client is rejected with `Missing key at ["text"]` and the continuation silently never lands.
   */
  async function sendContinuation(sessionID, config) {
    await ctx.session.prompt({ sessionID, text: config.message })
  }

  /** Re-reads the config, re-checks every guard, then injects once. */
  async function inject(sessionID, trigger) {
    const state = stateFor(sessionID)
    if (state.inFlight) return false
    if (state.busy) return false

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
    if (state.busy) return false

    state.inFlight = true
    try {
      await sendContinuation(sessionID, config)
      state.lastAssistantMessageID = decision.messageID
      state.lastInjectedAt = Date.now()
      state.lastConsecutive = decision.consecutive + 1
      state.busy = true // the injected prompt starts a new execution; `.started` confirms it
      // Remembered so the prompt hook can tell our own injection apart from real input.
      state.lastInjectedText = config.message.trim()
      state.lastInjectedTextUntil = Date.now() + OWN_MESSAGE_WINDOW_MS
      state.touchedAt = Date.now()

      if (config.log) {
        await writeLog("info", `continuation #${decision.consecutive + 1} (${trigger})`, {
          sessionID,
          agent: decision.agent,
        })
      }
      return true
    } catch (error) {
      state.busy = false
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

    // The user pressed Escape (execution.interrupted). Suppress the completion that follows the
    // abort once; a real user message clears the flag, so the next genuine idle can continue
    // normally.
    if (state.aborted) {
      state.aborted = false
      return
    }

    const { config, reset_nonce } = loadConfig(directory)
    const wasEnabled = state.lastEnabled
    state.lastEnabled = config.enabled

    if (!config.enabled) return

    // Switching the plugin back on starts a new burst. The nonce catches a re-enable even when
    // no execution completed while it was disabled (so wasEnabled never became false); the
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
   * A prompt admitted into the session ends the current burst: cancel any deferred continuation
   * and restart the cooldown clock, so a "continue" can never land alongside something the user
   * just sent.
   *
   * Our own injected continuation also arrives here (it is admitted through the same
   * `session.prompt` endpoint), so it is recognised by its text (within a short window) and
   * skipped. Without that, every injection would immediately reset `lastConsecutive`, which
   * would stop the backoff from ever growing.
   */
  async function onPrompt(input) {
    try {
      const sessionID = input?.sessionID
      if (typeof sessionID !== "string" || !sessionID) return

      const state = states.get(sessionID)
      if (!state) return

      const text = (typeof input?.prompt?.text === "string" ? input.prompt.text : messageEntry(input)?.text ?? "").trim()

      const own = Boolean(state.lastInjectedText) && Date.now() <= state.lastInjectedTextUntil && text === state.lastInjectedText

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
      state.busy = true // an admitted prompt starts (or continues) an execution
      state.touchedAt = Date.now()
    } catch {
      // A hook must never throw back into opencode.
    }
  }

  async function handleEvent(event) {
    if (!event || typeof event !== "object") return

    if (event.type === "session.deleted") {
      const data = eventData(event)
      const sessionID = data.info?.id ?? data.sessionID
      if (typeof sessionID === "string") dropSession(sessionID)
      return
    }

    if (event.type === "session.execution.started") {
      const sessionID = eventData(event).sessionID
      if (typeof sessionID === "string") {
        const state = stateFor(sessionID)
        state.busy = true
        state.touchedAt = Date.now()
      }
      return
    }

    if (event.type === "session.execution.interrupted") {
      const sessionID = eventData(event).sessionID
      if (typeof sessionID === "string") {
        const state = stateFor(sessionID)
        clearTimer(state)
        state.busy = false
        // Escape aborts the running turn. Remember it so the completion of an earlier prompt
        // does not immediately inject a "continue" and override the user's interruption.
        state.aborted = true
        state.touchedAt = Date.now()
      }
      return
    }

    if (event.type !== "session.execution.succeeded" && event.type !== "session.execution.failed") return

    const sessionID = eventData(event).sessionID
    if (typeof sessionID !== "string" || !sessionID) return

    const state = stateFor(sessionID)
    state.busy = false
    state.touchedAt = Date.now()

    sweep()
    try {
      await handleIdle(sessionID)
    } catch {
      // An event handler must never throw back into opencode.
    }
  }

  /**
   * `event.subscribe({types})` hands back an async iterable of events (callbacks passed as extra
   * arguments are ignored by the 2.x runtime). Pump it until the plugin is disposed.
   */
  async function startEventStream() {
    if (typeof ctx.event?.subscribe !== "function") return
    try {
      const stream = await Promise.resolve(ctx.event.subscribe({ types: WATCH_EVENTS }))
      if (!stream) return
      cleanups.push(() => {
        try {
          stream.return?.()
        } catch {
          // best effort
        }
      })
      for await (const event of stream) {
        try {
          await handleEvent(event)
        } catch {
          // An event handler must never break the pump.
        }
      }
    } catch (error) {
      await writeLog("error", "event stream failed", { error: String(error) })
    }
  }

  async function startPromptHook() {
    if (typeof ctx.session?.hook !== "function") return
    try {
      const registration = await ctx.session.hook("prompt", (input) => Promise.resolve(onPrompt(input)))
      cleanups.push(async () => {
        try {
          await registration?.dispose?.()
        } catch {
          // best effort
        }
      })
    } catch (error) {
      await writeLog("error", "prompt hook failed", { error: String(error) })
    }
  }

  // One line at startup so an install can be verified from the opencode log.
  await writeLog("info", `server ready (v${PLUGIN_VERSION}, enabled=${loadConfig(directory).config.enabled})`)

  void startEventStream()
  void startPromptHook()

  /**
   * opencode does not emit execution events for sessions that were already idle before the
   * server (re)started, so a restart would otherwise leave them stalled forever. Kick them
   * once here, using the busy/idle timestamps on the session list as the status source.
   */
  async function kickIdleSessions() {
    try {
      const list = unwrap(await ctx.session.list({}))
      if (!Array.isArray(list)) return
      const { config } = loadConfig(directory)
      for (const session of list) {
        const sessionID = session?.id
        if (typeof sessionID !== "string" || !sessionID) continue
        if (session?.time?.archived !== undefined && session.time.archived !== null) continue
        if (config.skip_subagents && session?.parentID) continue
        // The session list spans every project; only kick sessions that live in this location.
        const locationDirectory = session?.location?.directory
        if (typeof locationDirectory === "string" && locationDirectory && locationDirectory !== directory) continue
        if (sessionIsBusy(session)) continue
        handleIdle(sessionID).catch(() => {})
      }
    } catch {
      // Best effort; the next genuine idle will pick sessions up.
    }
  }
  void kickIdleSessions()

  return async () => {
    for (const cleanup of cleanups) {
      try {
        await cleanup()
      } catch {
        // best effort
      }
    }
    for (const state of states.values()) clearTimer(state)
    states.clear()
  }
}

export default { id, setup }
