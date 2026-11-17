#!/usr/bin/env node
/**
 * Installs EasyContinue into the global opencode config directory.
 *
 *   node scripts/install.mjs            # copy + patch config
 *   node scripts/install.mjs --dry-run  # show what would happen
 *
 * It copies this package to <config>/plugins/easy-continue and adds
 * "./plugins/easy-continue" to the plugin lists of <config>/opencode.json (server half)
 * and <config>/cli.json (TUI half, opencode 2.x).
 *
 * The folder is addressed through a relative spec on purpose: opencode resolves a plugin
 * package's exports["./server"] and exports["./tui"] entrypoints, so both the server and
 * TUI halves load from this single package.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const dryRun = process.argv.includes("--dry-run")

/**
 * Strip a UTF-8 BOM. `JSON.parse` rejects it, and editors on Windows commonly add one,
 * which used to make the installer give up on `opencode.json` and leave the server half
 * unregistered.
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Strip line and block comments without touching string literals. */
function stripJsonComments(text) {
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

/** Parse a JSON/JSONC config file, tolerating a BOM and comments. */
function readJsonFile(file) {
  return JSON.parse(stripJsonComments(stripBom(readFileSync(file, "utf8"))))
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const xdg = process.env.XDG_CONFIG_HOME
const configDir = join(xdg && xdg.trim() ? xdg : join(homedir(), ".config"), "opencode")
const pluginsDir = join(configDir, "plugins")
const targetDir = join(pluginsDir, "easy-continue")
const configFile = join(configDir, "opencode.json")
const cliConfigFile = join(configDir, "cli.json")
const legacyTuiConfigFile = join(configDir, "tui.json")
const spec = "./plugins/easy-continue"

function log(message) {
  console.log(`${dryRun ? "[dry-run] " : ""}${message}`)
}

log(`package:     ${packageRoot}`)
log(`config dir:  ${configDir}`)

/* -------------------------------------------------------------------- copy -- */

if (!dryRun) {
  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  for (const entry of ["src", "package.json", "tsconfig.json", "README.md"]) {
    const from = join(packageRoot, entry)
    if (!existsSync(from)) continue
    cpSync(from, join(targetDir, entry), { recursive: true })
  }
}
log(`copied ->    ${targetDir}`)

/* ------------------------------------------------------------------ config -- */

const keepLegacy = process.argv.includes("--keep-legacy")

/**
 * The original `opencode-auto-continue` injects the same message on the same event, so
 * leaving it enabled doubles every continuation. It is removed unless --keep-legacy is given.
 */
function isLegacyAutoContinue(entry) {
  const value = Array.isArray(entry) ? entry[0] : entry
  if (typeof value !== "string" || value === spec) return false
  const name = value.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? value
  return /auto-?continue/i.test(name)
}

/**
 * The server runtime reads plugins from opencode.json ("plugin" array); the 2.x CLI/TUI runtime
 * reads them from cli.json ("plugins" array, plural). Older opencode used tui.json for the TUI
 * half, which 2.3.0 migrates into cli.json automatically. Both current files must list the
 * package - each runtime then loads its own exports["./server"] / exports["./tui"] entrypoint.
 * Listing it only in opencode.json loads the server half but leaves the TUI half unloaded,
 * which means no slash command and no status indicator.
 */
function patchPluginList(file, label, { key = "plugin", defaults = {} } = {}) {
  let config = {}
  let bom = false
  if (existsSync(file)) {
    try {
      const text = readFileSync(file, "utf8")
      bom = text.charCodeAt(0) === 0xfeff
      config = JSON.parse(stripJsonComments(stripBom(text)))
    } catch (error) {
      console.error(`Could not parse ${file}: ${error.message}`)
      console.error(`Add "${spec}" to its "${key}" array by hand.`)
      process.exitCode = 1
      return { removed: [], found: [] }
    }
  }

  const plugins = Array.isArray(config[key]) ? config[key] : []
  const found = plugins.filter(isLegacyAutoContinue)
  const removed = keepLegacy ? [] : found
  const kept = plugins.filter((entry) => !removed.includes(entry))

  const specs = kept.map((item) => (Array.isArray(item) ? item[0] : item))
  const hasOurs = specs.includes(spec)
  const next = hasOurs ? kept : [...kept, spec]
  const pad = label.padEnd(15)

  if (hasOurs && removed.length === 0 && existsSync(file)) {
    log(`${pad} "${spec}" already present`)
    return { removed, found }
  }

  if (!dryRun) {
    if (existsSync(file)) writeFileSync(`${file}.bak`, readFileSync(file, "utf8"))
    const body = JSON.stringify({ ...defaults, ...config, [key]: next }, null, 2) + "\n"
    // Keep a BOM if the file had one, so editors that added it do not flip-flop.
    writeFileSync(file, (bom ? "\uFEFF" : "") + body, "utf8")
  }
  if (!hasOurs) log(`${pad} added "${spec}"`)
  for (const entry of removed) {
    log(`${pad} removed legacy plugin "${Array.isArray(entry) ? entry[0] : entry}"`)
  }
  log(`${pad} wrote ${file}`)
  return { removed, found }
}

/**
 * opencode's own migration moves theme/keybinds/tui out of opencode.json (and the old tui.json)
 * into cli.json, but only once. If this installer creates cli.json before opencode has migrated
 * anything, it carries those keys over itself so an existing setup is not silently ignored.
 */
function cliDefaults() {
  if (existsSync(cliConfigFile)) return {}
  const defaults = { $schema: "https://opencode.ai/v2/cli.json" }
  for (const file of [configFile, legacyTuiConfigFile]) {
    if (!existsSync(file)) continue
    try {
      const source = readJsonFile(file)
      for (const key of ["theme", "keybinds", "tui"]) {
        if (source[key] !== undefined && defaults[key] === undefined) defaults[key] = source[key]
      }
    } catch {
      // An unreadable config file is reported by patchPluginList below.
    }
  }
  return defaults
}

const serverConfig = patchPluginList(configFile, "opencode.json")
const cliConfig = patchPluginList(cliConfigFile, "cli.json", { key: "plugins", defaults: cliDefaults() })

if (keepLegacy && (serverConfig.found.length || cliConfig.found.length)) {
  console.log("")
  console.log("Note: --keep-legacy was passed, so the original auto-continue plugin stays enabled.")
  console.log("Both plugins inject when a session finishes, so expect doubled continuations.")
}

/* ------------------------------------------------------ config file migration -- */

/**
 * The settings file was renamed from auto-continue.json to easycontinue.json. The plugin still
 * reads the old name, so this is only about having one canonical file to edit from now on; the
 * original is left in place.
 */
function migrateConfigFile() {
  const label = "easycontinue.json".padEnd(15)
  const oldFile = join(configDir, "auto-continue.json")
  const newFile = join(configDir, "easycontinue.json")

  if (existsSync(newFile)) {
    log(`${label} already present`)
    return
  }
  if (!existsSync(oldFile)) {
    log(`${label} created on first use`)
    return
  }
  if (!dryRun) cpSync(oldFile, newFile)
  log(`${label} carried over from auto-continue.json`)
}

migrateConfigFile()

console.log("")
console.log("Done. Restart opencode, then use /easycontinue (or /ec) to toggle it.")
console.log("Use /editeasycontinueconfig (or /ecconfig) to open the config file in your editor.")
console.log("The current state is always visible in the status area under the prompt input.")
