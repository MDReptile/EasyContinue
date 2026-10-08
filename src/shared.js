/**
 * EasyContinue - shared configuration + decision logic.
 *
 * Imported by both entrypoints:
 *   - src/server.js  (server runtime: watches session.idle and injects the continuation)
 *   - src/tui.tsx    (TUI runtime: /auto-continue slash command + bottom status indicator)
 *
 * The two runtimes live in different processes, so all shared state goes through the
 * on-disk config file rather than memory.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const PLUGIN_ID = "easy-continue"
export const CONFIG_BASENAME = "auto-continue"
const CONFIG_EXTENSIONS = [".json", ".jsonc"]

export const DEFAULT_CONFIG = {
  /** Master switch. Toggled by the /auto-continue slash command. */
  enabled: false,
  /** Text injected as a user message to resume the agent. */
  message: "continue",
  /** Minimum delay between two consecutive auto-continues (ms). */
  cooldown_ms: 10000,
  /** cooldown_ms grows by this factor after every consecutive auto-continue (1 = flat). */
  backoff_multiplier: 1,
  /** Give up after this many consecutive auto-continues with no real user input. */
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

/** First existing config file inside `dir`, or null. */
export function findConfigFile(dir) {
  for (const ext of CONFIG_EXTENSIONS) {
    const file = join(dir, CONFIG_BASENAME + ext)
    if (existsSync(file)) return file
  }
  return null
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
 * Precedence: project `.opencode/auto-continue.json` > global config dir > defaults.
 *
 * Returns `{ config, file, files }` where `file` is the highest-precedence file that
 * exists (i.e. the one a toggle should edit).
 */
export function loadConfig(projectDir) {
  const dirs = configDirs(projectDir)
  const files = dirs.map(findConfigFile)

  let merged = { ...DEFAULT_CONFIG }
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i]
    if (!file) continue
    merged = normalizeConfig({ ...merged, ...readConfigFile(file) })
  }

  return { config: normalizeConfig(merged), file: files.find(Boolean) ?? null, files }
}

/** Convenience wrapper when only the config object is needed. */
export function readConfig(projectDir) {
  return loadConfig(projectDir).config
}

/* ------------------------------------------------------------------- save -- */

/**
 * Persist `enabled` and return the path that was written.
 *
 * Edits the effective config file when one exists, otherwise creates the global one.
 * A `.jsonc` file is never rewritten (that would drop the user's comments) - the flag
 * goes to a sibling `.json` instead, which wins for that single key.
 */
export function setEnabled(projectDir, enabled) {
  const { file } = loadConfig(projectDir)
  let target = file ?? join(globalConfigDir(), CONFIG_BASENAME + ".json")
  if (target.endsWith(".jsonc")) target = target.slice(0, -".jsonc".length) + ".json"

  const existing = existsSync(target) ? readConfigFile(target) : {}
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ ...existing, enabled }, null, 2) + "\n", "utf8")
  return target
}

/* --------------------------------------------------------------- messages -- */

/** Concatenated text of a message's text parts. */
export function messageText(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : []
  return parts
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim()
}

/** Newest assistant message plus the agent/model that produced it. */
export function findLastAssistant(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info
    if (info?.role !== "assistant") continue
    const providerID = info.model?.providerID ?? info.providerID
    const modelID = info.model?.modelID ?? info.modelID
    return {
      id: info.id,
      agent: info.agent,
      model: providerID && modelID ? { providerID, modelID } : undefined,
    }
  }
  return null
}

/** Agent of the newest user message (fallback when the assistant entry has none). */
export function findLastUserAgent(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info
    if (info?.role === "user" && info.agent) return info.agent
  }
  return null
}

/**
 * How many auto-continues are pending at the tail of the conversation.
 *
 * Derived from the transcript (not from memory) so the count survives restarts and stays
 * identical in the server and TUI processes. A real user message resets it to 0.
 */
export function countTrailingContinues(messages, continueText) {
  const wanted = continueText.trim().toLowerCase()
  let count = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info
    if (info?.role !== "user") continue
    if (messageText(messages[i]).toLowerCase() !== wanted) break
    count++
  }
  return count
}

/** A session is idle when the server reports no status, or an explicit `idle`. */
export function isIdleStatus(statusMap, sessionID) {
  const status = statusMap?.[sessionID]
  if (!status) return true
  return status.type === "idle"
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

  // The agent produced nothing new since our last injection - do not loop.
  if (options.lastAssistantMessageID && options.lastAssistantMessageID === lastAssistant.id) {
    return { ok: false, reason: "already-continued", messageID: lastAssistant.id }
  }

  const consecutive = countTrailingContinues(messages, config.message)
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

/** One-line summary of the active settings, used by the TUI indicator. */
export function describeConfig(config) {
  const bits = [config.message]
  if (config.max_consecutive > 0) bits.push(`max ${config.max_consecutive}`)
  bits.push(`${Math.round(config.cooldown_ms / 1000)}s`)
  if (config.backoff_multiplier > 1) bits.push(`x${config.backoff_multiplier}`)
  return bits.join(" · ")
}
