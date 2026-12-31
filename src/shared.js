/**
 * EasyContinue - shared configuration + decision logic.
 *
 * Imported by both entrypoints:
 *   - src/server.js  (server runtime: watches session.execution.* and injects the continuation)
 *   - src/tui.tsx    (TUI runtime: /easycontinue slash command + bottom status indicator)
 *
 * The two runtimes live in different processes, so all shared state goes through the
 * on-disk config file rather than memory.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const PLUGIN_ID = "easy-continue"
/**
 * Plugin version, taken from the package.json next to the installed plugin folder so there is
 * exactly one source of truth. Falls back to "0.0.0" if the file cannot be read, since a missing
 * version string must never stop the plugin from loading.
 */
export const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
    )
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0"
  } catch {
    return "0.0.0"
  }
})()
/** Canonical config filename, without the extension. */
export const CONFIG_BASENAME = "easycontinue"
/** Pre-rename filename. Still read so existing settings carry over, never written. */
export const LEGACY_CONFIG_BASENAME = "auto-continue"
/**
 * Extensions in ascending precedence, so a plain `.json` beats a sibling `.jsonc`.
 *
 * That ordering is load-bearing: the toggle writes a `.json` next to an existing `.jsonc` rather
 * than rewriting it (which would destroy the user's comments), and it only wins if `.json` ranks
 * higher. Get this backwards and toggling appears to do nothing whenever a `.jsonc` exists.
 */
const CONFIG_EXTENSIONS = [".jsonc", ".json"]

export const DEFAULT_CONFIG = {
  /** Master switch. Toggled by the /easycontinue slash command. */
  enabled: false,
  /** Text injected as a user message to resume the agent. */
  message: "continue",
  /** Minimum delay between two consecutive continuations (ms). */
  cooldown_ms: 10000,
  /** cooldown_ms grows by this factor after every consecutive continuation (1 = flat). */
  backoff_multiplier: 1,
  /** Give up after this many consecutive continuations with no real user input. */
  max_consecutive: 5,
  /** Ignore subagent/child sessions (they are usually driven by their parent). */
  skip_subagents: true,
  /** Optional allow-list of agent names. null/empty = every agent. */
  agents: null,
  /** Write an entry to the opencode log whenever a continuation is injected. */
  log: true,
}

/* ------------------------------------------------------------------ paths -- */

/** opencode's global config directory (honours XDG_CONFIG_HOME). */
export function globalConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME
  const base = typeof xdg === "string" && xdg.trim() ? xdg : join(homedir(), ".config")
  return join(base, "opencode")
}

/** Config directories, highest precedence first. */
export function configDirs(projectDir) {
  const dirs = []
  if (typeof projectDir === "string" && projectDir.trim()) dirs.push(join(projectDir, ".opencode"))
  dirs.push(globalConfigDir())
  return dirs
}

/**
 * Config files present in `dir`, lowest precedence first.
 *
 * The legacy `auto-continue.json` name is still honoured so a config written for the original
 * plugin keeps working, but the canonical `easycontinue.json` always wins when both exist.
 */
export function configFilesIn(dir) {
  const names = [
    ...CONFIG_EXTENSIONS.map((ext) => LEGACY_CONFIG_BASENAME + ext),
    ...CONFIG_EXTENSIONS.map((ext) => CONFIG_BASENAME + ext),
  ]
  return names.map((name) => join(dir, name)).filter(existsSync)
}

/** True when `file` uses the legacy pre-rename filename. */
export function isLegacyConfigPath(file) {
  const name = basename(file)
  return CONFIG_EXTENSIONS.some((ext) => name === LEGACY_CONFIG_BASENAME + ext)
}

/** Highest-precedence config file inside `dir`, or null. */
export function findConfigFile(dir) {
  const files = configFilesIn(dir)
  return files.length ? files[files.length - 1] : null
}

/* ------------------------------------------------------------------ parse -- */

/** Strip line and block comments without touching string literals. */
export function stripJsonComments(text) {
  let out = ""
  let inString = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === "\n") {
        inLine = false
        out += ch
      }
      continue
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false
        i++
      }
      continue
    }
    if (inString) {
      out += ch
      if (ch === "\\") {
        out += next ?? ""
        i++
        continue
      }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      inLine = true
      i++
      continue
    }
    if (ch === "/" && next === "*") {
      inBlock = true
      i++
      continue
    }
    out += ch
  }
  return out
}

/** Raw object from a config file; `{}` when missing or malformed. */
export function readConfigFile(file) {
  try {
    const parsed = JSON.parse(stripJsonComments(readFileSync(file, "utf8")))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    return parsed
  } catch {
    return {}
  }
}

function numberOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function clampInt(value, fallback, min) {
  return Math.max(min, Math.floor(numberOr(value, fallback)))
}

/** Coerce a partial config into a fully populated, validated config. */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const agents = Array.isArray(source.agents)
    ? source.agents.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : []
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CONFIG.enabled,
    message:
      typeof source.message === "string" && source.message.trim() ? source.message : DEFAULT_CONFIG.message,
    cooldown_ms: clampInt(source.cooldown_ms, DEFAULT_CONFIG.cooldown_ms, 0),
    backoff_multiplier: Math.max(1, numberOr(source.backoff_multiplier, DEFAULT_CONFIG.backoff_multiplier)),
    max_consecutive: clampInt(source.max_consecutive, DEFAULT_CONFIG.max_consecutive, 0),
    skip_subagents:
      typeof source.skip_subagents === "boolean" ? source.skip_subagents : DEFAULT_CONFIG.skip_subagents,
    agents: agents.length ? agents : null,
    log: typeof source.log === "boolean" ? source.log : DEFAULT_CONFIG.log,
  }
}

/* ------------------------------------------------------------------- load -- */

/**
 * Resolve the effective config.
 * Precedence, lowest to highest: global dir < project `.opencode` dir, and within a directory
 * `auto-continue.*` < `easycontinue.*`.
 *
 * Returns `{ config, file, files, legacy }` where `file` is the highest-precedence file that
 * exists and `legacy` says whether any of them used the old filename.
 */
export function loadConfig(projectDir) {
  const ordered = [] // lowest precedence first
  for (const dir of configDirs(projectDir).toReversed()) ordered.push(...configFilesIn(dir))

  let merged = { ...DEFAULT_CONFIG }
  let raw = {}
  for (const file of ordered) {
    const parsed = readConfigFile(file)
    raw = { ...raw, ...parsed }
    merged = normalizeConfig({ ...merged, ...parsed })
  }

  return {
    config: normalizeConfig(merged),
    file: ordered.length ? ordered[ordered.length - 1] : null,
    files: ordered,
    legacy: ordered.some(isLegacyConfigPath),
    // Bumped by setEnabled on every enable so a re-enable is observable across processes,
    // even when no session.idle fires while the plugin is off.
    reset_nonce: numberOr(raw.reset_nonce, 0),
  }
}

/** Convenience wrapper when only the config object is needed. */
export function readConfig(projectDir) {
  return loadConfig(projectDir).config
}

/* ------------------------------------------------------------------- save -- */

/**
 * The file a write should target: always the canonical name, next to the highest-precedence
 * file that currently exists (so it shadows a legacy config rather than editing it), and in
 * the global config dir when nothing exists yet.
 *
 * Writing a sibling `.json` rather than the file itself also means a hand-written `.jsonc`
 * never has its comments destroyed.
 */
export function configTargetFile(projectDir) {
  const { file } = loadConfig(projectDir)
  return join(file ? dirname(file) : globalConfigDir(), CONFIG_BASENAME + ".json")
}

/** Persist `enabled` and return the path that was written. */
export function setEnabled(projectDir, enabled) {
  const target = configTargetFile(projectDir)
  const existing = existsSync(target) ? readConfigFile(target) : {}
  mkdirSync(dirname(target), { recursive: true })
  const next = { ...existing, enabled }
  // Every enable starts a fresh burst. The server and TUI read the nonce and reset their
  // counters when it changes, so a re-enable resets even if no idle fired while disabled.
  if (enabled) next.reset_nonce = Date.now()
  writeFileSync(target, JSON.stringify(next, null, 2) + "\n", "utf8")
  return target
}

/**
 * Make sure the target config file exists and contains every setting, then return its path.
 * Used by the "edit config" command so there is always a complete file to open.
 *
 * The file is merged rather than only created when missing: the toggle writes just `enabled`, so
 * opening the config right after a toggle used to show a one-key file with no way to change the
 * message, cooldown, limit, and so on. Existing values win, so hand edits are never lost.
 */
export function ensureConfigFile(projectDir) {
  const target = configTargetFile(projectDir)
  const { config } = loadConfig(projectDir)
  const existing = existsSync(target) ? readConfigFile(target) : {}
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ ...config, ...existing }, null, 2) + "\n", "utf8")
  return target
}

/* --------------------------------------------------------------- messages -- */

/**
 * Transcript entries come in two shapes depending on the opencode generation:
 *   - v1 (<= 1.x): `{ info: { id, role, agent, model, error }, parts: [...] }`
 *   - v2 (>= 2.x): `{ id, type: "user" | "assistant" | ..., text, agent, model, error, content }`
 * Every helper below normalizes through `messageEntry` so both shapes work.
 */

/** Concatenated text out of a v1 parts array. */
function joinParts(parts) {
  return (Array.isArray(parts) ? parts : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
}

/** Concatenated text out of a v2 assistant content array. */
function joinContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("")
}

/**
 * Normalize one transcript entry into `{ id, role, text, agent, model, error }`.
 * Returns null for anything unusable.
 */
export function messageEntry(entry) {
  if (!entry || typeof entry !== "object") return null
  const info = entry.info ?? entry

  const role =
    typeof info.role === "string" ? info.role : typeof info.type === "string" ? info.type : undefined
  const id = typeof info.id === "string" ? info.id : undefined

  let text
  if (typeof info.text === "string") text = info.text
  else if (Array.isArray(entry.parts)) text = joinParts(entry.parts)
  else if (Array.isArray(info.parts)) text = joinParts(info.parts)
  else if (Array.isArray(info.content)) text = joinContent(info.content)
  else text = ""

  const rawModel = typeof info.model === "object" && info.model !== null ? info.model : undefined
  const providerID = rawModel?.providerID ?? info.providerID
  const modelID = rawModel?.modelID ?? rawModel?.id ?? info.modelID

  return {
    id,
    role,
    text: text.trim(),
    agent: typeof info.agent === "string" ? info.agent : undefined,
    model: providerID && modelID ? { providerID, modelID } : undefined,
    error: info.error,
  }
}

/** Concatenated display text of a message in either transcript shape. */
export function messageText(message) {
  return messageEntry(message)?.text ?? ""
}

/** Newest assistant message plus the agent/model that produced it. */
export function findLastAssistant(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messageEntry(messages[i])
    if (!entry || entry.role !== "assistant") continue
    return { id: entry.id, agent: entry.agent, model: entry.model, error: entry.error }
  }
  return null
}

/** Agent of the newest user message (fallback when the assistant entry has none). */
export function findLastUserAgent(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messageEntry(messages[i])
    if (entry?.role === "user" && entry.agent) return entry.agent
  }
  return null
}

/** Newest message id in the transcript, or undefined when there is none. */
export function newestMessageID(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messageEntry(messages[i])?.id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

/**
 * How many auto-continues are pending at the tail of the conversation.
 *
 * Derived from the transcript (not from memory) so the server and TUI always agree. A real user
 * message resets it to 0.
 *
 * `baselineMessageID` marks where a fresh burst starts: anything at or before that message is
 * ignored. The server and TUI set it when the plugin starts (so restarting opencode resets the
 * count) and when the plugin is switched back on (so re-enabling resets it too).
 */
export function countTrailingContinues(messages, continueText, baselineMessageID) {
  const wanted = continueText.trim().toLowerCase()
  let count = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messageEntry(messages[i])
    if (baselineMessageID && entry?.id === baselineMessageID) break
    if (entry?.role !== "user") continue
    if (entry.text.toLowerCase() !== wanted) break
    count++
  }
  return count
}

/** A session is idle when the v1 status map holds no status, or an explicit `idle`. */
export function isIdleStatus(statusMap, sessionID) {
  const status = statusMap?.[sessionID]
  if (!status) return true
  return status.type === "idle"
}

/**
 * True when a v2 session info (session.list entry or session.get result) shows the session
 * running: `time.busy` was stamped after `time.idle`. A session that never ran has neither.
 */
export function sessionIsBusy(info) {
  const busy = info?.time?.busy
  const idle = info?.time?.idle
  if (typeof busy !== "number") return false
  if (typeof idle !== "number") return true
  return busy > idle
}

/** Cooldown before the next injection, growing with `backoff_multiplier`. */
export function effectiveCooldown(config, consecutive) {
  const steps = Math.max(0, consecutive - 1)
  return config.cooldown_ms * Math.pow(config.backoff_multiplier, steps)
}

/* --------------------------------------------------------------- decision -- */

/**
 * Decide whether the session should be continued.
 *
 * Pure function, so the server and the TUI always reach the same conclusion.
 */
export function evaluateContinue(messages, config, options = {}) {
  if (!config.enabled) return { ok: false, reason: "disabled" }

  const lastAssistant = findLastAssistant(messages)
  if (!lastAssistant?.id) return { ok: false, reason: "no-assistant-message" }

  // The user pressed Escape (or otherwise aborted the turn). Do not immediately tell the
  // agent to keep going - that would override the user's explicit interruption.
  if (lastAssistant.error?.name === "MessageAbortedError") {
    return { ok: false, reason: "aborted", messageID: lastAssistant.id }
  }

  // The agent produced nothing new since our last injection - do not loop.
  if (options.lastAssistantMessageID && options.lastAssistantMessageID === lastAssistant.id) {
    return { ok: false, reason: "already-continued", messageID: lastAssistant.id }
  }

  const consecutive = countTrailingContinues(messages, config.message, options.baselineMessageID)
  if (config.max_consecutive > 0 && consecutive >= config.max_consecutive) {
    return { ok: false, reason: "max-consecutive", consecutive, messageID: lastAssistant.id }
  }

  const agent = lastAssistant.agent ?? findLastUserAgent(messages) ?? undefined
  if (config.agents && agent && !config.agents.includes(agent)) {
    return { ok: false, reason: "agent-not-allowed", agent, messageID: lastAssistant.id }
  }

  return {
    ok: true,
    reason: "continue",
    consecutive,
    agent,
    model: lastAssistant.model,
    messageID: lastAssistant.id,
  }
}

/** Some SDK calls resolve to `{ data }`, others to the payload itself. */
export function unwrap(response) {
  if (response && typeof response === "object" && "data" in response && response.data !== undefined) {
    return response.data
  }
  return response
}

/**
 * Longest the configured `message` may be in the status line before it is cut short. A configured
 * message can be a full sentence, which would swamp a one-line indicator.
 */
export const MESSAGE_PREVIEW_LENGTH = 15

/** Trim `text` to `limit` characters, marking a cut with an ellipsis so it stays exactly `limit`. */
export function truncate(text, limit = MESSAGE_PREVIEW_LENGTH) {
  const value = typeof text === "string" ? text : String(text ?? "")
  if (value.length <= limit) return value
  return value.slice(0, Math.max(0, limit - 1)) + "…"
}

/**
 * How much continuation budget is left, e.g. `2/5 left`.
 *
 * `used` is how many continuations the current session has already spent. It is omitted when there
 * is no current session to measure, in which case only the configured cap can be shown.
 */
function describeBudget(config, used) {
  if (config.max_consecutive <= 0) return "unlimited"
  if (typeof used !== "number" || !Number.isFinite(used)) return `${config.max_consecutive} max`
  const remaining = Math.max(0, config.max_consecutive - used)
  return `${remaining}/${config.max_consecutive} left`
}

/**
 * One-line summary of the active settings for the TUI indicator, e.g.
 * `Continue. Do n… · 2/5 left · 10s`.
 */
export function describeConfig(config, used) {
  const bits = [truncate(config.message), describeBudget(config, used)]
  bits.push(`${Math.round(config.cooldown_ms / 1000)}s`)
  if (config.backoff_multiplier > 1) bits.push(`x${config.backoff_multiplier}`)
  return bits.join(" · ")
}
