# EasyContinue

An [opencode](https://opencode.ai) plugin that automatically sends a continuation prompt when an
agent session goes idle, so long multi-step tasks keep moving without you retyping `continue`.

It is a rewrite of [`hjzccc/opencode-auto-continue`](https://github.com/hjzccc/opencode-auto-continue)
with a slash command, a live status line, transcript-derived counters, optional exponential
backoff, subagent skipping, and an abort guard.

## Features

### Continuation engine

- Sends a configurable message on `session.idle`.
- Uses the agent and model of the last assistant turn, so context continuity is preserved.
- Prefers `promptAsync` when the runtime exposes it, falling back to `prompt`.
- Re-reads the config on every idle, so a toggle or a hand edit applies immediately.
- Understands both opencode event shapes: v1 events carry `properties`, v2 events carry `data`.

### Safety guards

- `max_consecutive` caps a burst of continuations; `0` means unlimited.
- The same assistant turn is never continued twice.
- **Escape/abort is respected.** A turn aborted with `MessageAbortedError` is never continued, so
  an explicit interruption is not overridden by a `continue`.
- A real message from you cancels any deferred continuation and resets the cooldown and backoff.
- Restarting opencode or switching EasyContinue back on starts a new burst, so `max_consecutive`
  no longer counts continuations from before the restart or the re-enable.
- The plugin's own injected message is recognised and does not reset its own cooldown.
- Subagent/child sessions are skipped by default.
- Optional agent allow-list.
- Never injects into a `busy` or `retry` session.
- Per-session state is dropped on `session.deleted` and swept after an hour of silence.

### TUI

- `/easycontinue` (aliases `/ec`, `/auto-continue`, `/autocontinue`, `/ac`) toggles it.
- `/editeasycontinueconfig` (alias `/ecconfig`) opens the config file in your OS editor.
- A live status line in opencode's `app_bottom` slot shows the state, the message, the remaining
  budget, and the cooldown.
- Turning it on while the current session is already idle kicks the session once immediately.

### Configuration

- Global and project config files, merged with the project file winning.
- `.json` beats a sibling `.jsonc`; the legacy `auto-continue.*` name is still read.
- Every value is validated and clamped, so a typo degrades to the default.
- The toggle writes only `enabled`, preserving every other key.
- A `.jsonc` is never rewritten (that would destroy comments); the toggle writes a sibling `.json`.

### Installer

- Copies the plugin to `<config>/plugins/easy-continue`.
- Registers it in **both** `opencode.json` (server half) and `tui.json` (TUI half).
- Removes the legacy `opencode-auto-continue` plugin unless `--keep-legacy` is passed.
- Migrates `auto-continue.json` to `easycontinue.json`.
- Tolerates a UTF-8 BOM and JSONC comments in `opencode.json`.
- Writes `.bak` backups before touching either config file.
- Supports `--dry-run`.

### Prompt caching

EasyContinue never touches the system prompt or the start of the transcript. It only appends a
user message when a session goes idle, so updating the plugin does not invalidate the provider's
prompt cache. If a cache miss happens after an opencode upgrade, it comes from opencode's own
system prompt or version change, not from this plugin.

## Install

```bash
npm run install:local
```

That copies the plugin to `<config>/plugins/easy-continue` (i.e.
`~/.config/opencode/plugins/easy-continue` on Linux/macOS,
`C:\Users\<you>\.config\opencode\plugins\easy-continue` on Windows) and registers it in **two**
config files:

```jsonc
// <config>/opencode.json   -> the server half (the continuation engine)
{ "plugin": ["./plugins/easy-continue"] }
```

```jsonc
// <config>/tui.json        -> the TUI half (slash command + status line)
{ "$schema": "https://opencode.ai/tui.json", "plugin": ["./plugins/easy-continue"] }
```

Both are required. opencode's server runtime reads plugins from `opencode.json`, but the TUI
runtime reads them from `tui.json` (`ConfigPaths.fileInDirectory(config, "tui")`). Listing the
plugin only in `opencode.json` loads the engine but silently omits the command and the indicator.

`.bak` copies are written before either file is touched. Preview with
`npm run install:local -- --dry-run`.

### The original plugin is removed for you

`opencode-auto-continue` injects the same message on the same `session.idle` event, so leaving it
enabled would double every continuation. The installer detects it in your `plugin` array and
removes it:

```
opencode.json   added "./plugins/easy-continue"
opencode.json   removed legacy plugin "opencode-auto-continue"
opencode.json   wrote ~/.config/opencode/opencode.json
tui.json        added "./plugins/easy-continue"
tui.json        wrote ~/.config/opencode/tui.json
```

Unrelated plugins and other config keys are left alone. Pass `--keep-legacy` if you want to keep
both (you'll get doubled continuations).

Your existing `~/.config/opencode/auto-continue.json` from the original plugin is **carried
forward**: the installer copies it to `easycontinue.json` (leaving the original in place), and the
plugin still reads the old name as a lower-precedence fallback. If it says `"enabled": true` then
EasyContinue starts enabled and the status line reads `● EasyContinue ON` on first launch.

<details>
<summary>Installing by hand</summary>

1. Copy the repo contents into `~/.config/opencode/plugins/easy-continue/` — at minimum `src/`,
   `package.json` and `tsconfig.json` (the last supplies `jsxImportSource` for `src/tui.tsx`).
2. Add `"./plugins/easy-continue"` to the `plugin` array in **both**
   `~/.config/opencode/opencode.json` (server half) and `~/.config/opencode/tui.json` (TUI half),
   and delete `"opencode-auto-continue"` from `opencode.json`.
3. Restart opencode.

The relative path is resolved against the config file that declares it, so it works no matter
where you start opencode from.

</details>

## Usage

Both commands appear in the command palette under **EasyContinue**.

| Command | Aliases | What it does |
|---|---|---|
| `/easycontinue` | `/ec`, `/auto-continue`, `/autocontinue`, `/ac` | Turn automatic continuation on or off |
| `/editeasycontinueconfig` | `/ecconfig` | Open the config file in your OS editor |

### Toggle it

Type `/easycontinue` (or just `/ec`). A toast confirms the new state.

The switch is written straight to the config file, so it survives restarts and is picked up by
the running server immediately. If the current session is already idle, turning it on continues
that session once right away. Turning it on also starts a new burst, so a session that already hit
`max_consecutive` gets a fresh budget.

### Edit the config

`/editeasycontinueconfig` opens the config file in whatever app your OS associates with `.json` —
VS Code, Notepad, and so on. If the file does not exist yet it is created first, seeded with all
of your resolved settings, so there is always something complete to edit.

This is only a shortcut to the real file on disk: EasyContinue never edits it from inside the TUI.
Changes are picked up on the next `session.idle`.

### See the state

A status line is rendered in opencode's `app_bottom` slot, visible on every screen:

```
  ● EasyContinue ON  Continue. Do n… · 2/5 left · 10s
```

```
  ○ EasyContinue OFF  /easycontinue to enable
```

- `●` / `○` is the enabled state — success colour when on, muted when off.
- `Continue. Do n…` is the configured `message`, cut to 15 characters so a long directive cannot
  swamp the line.
- `2/5 left` is how many continuations the **current session** can still make before
  `max_consecutive` stops it, counted from that session's transcript. It reads `unlimited` when
  `max_consecutive` is `0`, and falls back to just the cap (`5 max`) on the home screen, where there
  is no session to measure.
- `10s` is the cooldown, and `x2` appears when `backoff_multiplier` is above `1`.

The line re-reads the config on every `session.idle`, so hand edits, `/easycontinue` and your own
messages all show up without a refresh.

## Configuration

Settings come from two places and are merged, with the project file winning:

| Location | Scope |
|---|---|
| `<config>/easycontinue.json` | global — applies to every project |
| `<project>/.opencode/easycontinue.json` | project — merged over the global file |

`<config>` is `~/.config/opencode`, or `$XDG_CONFIG_HOME/opencode` when that is set. On Windows it
is `C:\Users\<you>\.config\opencode`. A project file only needs the keys it wants to change.

Within one directory `.json` beats a `.jsonc` of the same name, and both beat the old
`auto-continue.json` / `auto-continue.jsonc`. That legacy name is still read so an existing setup
keeps working, but nothing ever writes to it — new writes always go to `easycontinue.json`.

Everything is optional. With no files at all the defaults below apply, and every value is validated
and clamped on load, so a typo degrades to the default rather than breaking the plugin.

```json
{
  "enabled": false,
  "message": "continue",
  "cooldown_ms": 10000,
  "backoff_multiplier": 1,
  "max_consecutive": 5,
  "skip_subagents": true,
  "agents": null,
  "log": true
}
```

| Option | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `false` | Master switch. Toggled by `/easycontinue`. |
| `message` | `string` | `"continue"` | Text injected as a user message. Shown in the status line, cut to 15 characters. |
| `cooldown_ms` | `number` | `10000` | Minimum delay between two consecutive continuations. |
| `backoff_multiplier` | `number` | `1` | `cooldown_ms` grows by this factor per consecutive continuation. `2` gives 10s, 20s, 40s… |
| `max_consecutive` | `number` | `5` | Stop after this many continuations with no real user input. `0` = unlimited. The remainder is shown in the status line. |
| `skip_subagents` | `boolean` | `true` | Ignore child/subagent sessions. |
| `agents` | `string[] \| null` | `null` | Only continue for these agents, e.g. `["build"]`. `null` or `[]` = every agent. |
| `log` | `boolean` | `true` | Log each injection to the opencode log (`service=easy-continue`). |

The toggle writes `enabled` into the file a write should target: the canonical name
(`easycontinue.json`) in the directory of the highest-precedence config that exists, or the global
directory when there is none. Other keys are preserved. An existing `.jsonc` is never rewritten —
that would destroy your comments — so the flag goes to a sibling `.json` instead, which is why
`.json` outranks `.jsonc` above.

Use `/editeasycontinueconfig` to open whichever file that is.

### Choosing a `message`

This is the setting most worth revisiting. A bare `"continue"` gets the job done, but the agent
reads its own transcript: after a few of them it starts *expecting* to be continued and ends every
turn early, which burns through `max_consecutive` fast and makes it look like the plugin stopped
working. A short directive holds up much better over a long run:

```json
{ "message": "Continue. Do not stop until all open tasks are complete." }
```

For genuinely long unattended stretches, pair that with `"max_consecutive": 0` (unlimited) — the
other guards still apply.

### About `cooldown_ms`

It is a floor on how often continuations can fire in a session, not a delay before the first one —
enabling while idle continues immediately. If a session goes idle again sooner than `cooldown_ms`
after the last continuation, that one is *deferred* to a timer rather than dropped. When the timer
fires it re-checks everything — the config, whether the session is still idle, and whether you have
typed since — so a pending cooldown can never inject into a stale session.

`backoff_multiplier` stretches that floor as a burst goes on: with `cooldown_ms: 10000` and
`backoff_multiplier: 2`, the gaps before the 1st, 2nd, 3rd and 4th continuations are 0s, 10s, 20s
and 40s.

Sending a message yourself clears the cooldown and cancels anything pending, so you always take
precedence over the plugin.

## How it works

opencode loads a plugin package through two independent entrypoints, so this package ships two
halves that share one config file:

```
package.json
  exports["./server"] -> src/server.js   runs in the opencode server
  exports["./tui"]    -> src/tui.tsx     runs in the TUI process
```

Because the two runtimes read different config files, the package is listed in both
`opencode.json` (server) and `tui.json` (TUI) — each runtime then resolves only its own
entrypoint from `exports`, which is why one package can supply both halves without them
colliding.

**`src/server.js`** subscribes to the `event` hook, plus `chat.message` to watch your input. On
every `session.idle` it:

1. re-reads the config (so a toggle or a hand edit applies at once)
2. skips subagent sessions when `skip_subagents` is set
3. loads the transcript and decides via `evaluateContinue()` in `src/shared.js`
4. re-checks that the session is still idle — the cooldown may have deferred us, and
   `busy`/`retry` sessions are never interrupted
5. sends the continuation with the agent and model of the last assistant turn, so context
   continuity is preserved

Guards against runaway loops:

- the transcript tail is scanned for consecutive `continue` messages; `max_consecutive` caps them
  and any real user message resets the count. Restarting opencode or switching the plugin back on
  also resets the count, so a fresh burst starts with a full budget
- the same assistant turn is never continued twice
- **pressing Escape aborts the turn** — the assistant message carries a `MessageAbortedError`, and
  the plugin refuses to continue it, so an explicit interruption is never overridden by a
  `continue`
- the cooldown (optionally backed off) is enforced, with a deferred re-check rather than a blind
  sleep
- a message from **you** cancels any deferred continuation and restarts the cooldown, so a
  `continue` never lands alongside something you just sent (it also resets the backoff, since your
  message ends the current burst)
- per-session state is dropped on `session.deleted` and swept after an hour of silence
- both opencode event shapes are understood: v1 events carry `properties`, v2 events carry `data`

**`src/tui.tsx`** registers `/easycontinue` and `/editeasycontinueconfig` through
`api.keymap.registerLayer`, and renders the indicator into the `app_bottom` host slot. When you
switch EasyContinue on while the current session is already idle, it kicks the session once using
the same decision function, so the feature feels immediate. The config command is just a shortcut:
it resolves the write-target file, seeds it with the resolved settings if missing, and hands it to
your OS.

**`src/shared.js`** holds the config reader/writer and the pure decision logic used by both
halves, which is what keeps them in agreement without any IPC.

### Prompt caching

EasyContinue never touches the system prompt or the start of the transcript. It only appends a
user message when a session goes idle, so updating the plugin does not invalidate the provider's
prompt cache. If a cache miss happens after an opencode upgrade, it comes from opencode's own
system prompt or version change, not from this plugin.

## Development

```bash
npm test          # helpers, config precedence, the decision engine, the server hooks, module shapes
npm run test:tui  # drives the real TUI plugin against stubbed renderer modules
npm run test:e2e  # installs into a throwaway profile and continues a real opencode session
```

`npm run test:tui` transpiles `src/tui.tsx` with esbuild (fetched via `npx`, so it needs network
access the first time) and executes it against stand-ins for `solid-js` and
`@opentui/solid/jsx-runtime`.

`npm run test:e2e` needs `opencode` on `PATH` and network access to a free model. It builds an
isolated profile under `.test-profile/e2e`, runs the real installer, starts `opencode serve`, sends
one prompt, and verifies that the server half injects exactly two continuations (the configured
`max_consecutive`) and then stops. The default model is `opencode/deepseek-v4.1-flash-free`;
override it with `E2E_MODEL`, `E2E_PORT`, or `E2E_PROFILE`.

The unit suite covers the abort guard, the `max_consecutive` cap, the v1/v2 event shapes, the
installer's BOM handling, and the TUI command/indicator registration.

## Troubleshooting

**Check the log first.** Both halves write a line to the opencode log at startup, so you can
tell exactly which half loaded:

```bash
grep -a 'easy-continue\|server ready\|tui ready' ~/.local/share/opencode/log/opencode.log | tail
```

On Windows the log is at `C:\Users\<you>\.local\share\opencode\log\opencode.log`.

- `server ready (enabled=…)` → the engine loaded (listed in `opencode.json`).
- `tui ready: /easycontinue registered, app_bottom slot mounted` → the command and indicator
  loaded (listed in `tui.json`).

If you only see `server ready`, the plugin is missing from `tui.json`. Re-run the installer.

**The command does not appear.** Restart opencode after installing — plugins load at startup.
Check that `./plugins/easy-continue` is in the `plugin` array of **`tui.json`** (not just
`opencode.json`).

**The status line is missing.** The `app_bottom` slot renders between the session view and the
bottom bar, so it needs one free row; try resizing or scrolling. The command still works without
the indicator.

**It continues too often.** Lower `max_consecutive`, raise `cooldown_ms`, or set
`backoff_multiplier` to `2`.

**It stops too early.** `max_consecutive` is counted from the transcript. If your agent ends
turns by writing `continue` itself, or you keep typing it by hand, the count looks higher than
it is — change `message` to something distinctive like `"keep going"`. Restarting opencode or
toggling EasyContinue off and on starts a new burst with a full budget.

**It continued after I pressed Escape.** This should not happen: the plugin checks the last
assistant message for `MessageAbortedError` and also suppresses the idle that follows a
`session.error` abort. If you see it, check that the server half is actually loaded
(`server ready` in the log) and that you are on a build that includes the abort guard.

**The installer says it cannot parse `opencode.json`.** Older builds used `JSON.parse` directly
and failed on a UTF-8 BOM or JSONC comments. The current installer strips both before parsing and
preserves the BOM on write. Re-run `npm run install:local`.

**Two plugins are fighting.** If you installed with `--keep-legacy`, both plugins are still active.
Re-run `npm run install:local` without the flag to remove the old one.
