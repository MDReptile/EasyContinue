# EasyContinue

An [opencode](https://opencode.ai) plugin that automatically sends a continuation prompt when an
agent session goes idle, so long multi-step tasks keep moving without you retyping `continue`.

**Requires opencode 2.x** (the plugin uses the 2.x `{ id, setup }` plugin contract; opencode 1.x
builds are not supported).

It was inspired directly by [`hjzccc/opencode-auto-continue`](https://github.com/hjzccc/opencode-auto-continue),
and keeps the core idea of prompting an idle agent to keep going. EasyContinue adds unique features
on top: a slash command, a live status line, transcript-derived counters, optional exponential
backoff, subagent skipping, an agent allow-list, and an abort guard.

## Features

### Continuation engine

- Sends a configurable message when a session execution finishes (`session.execution.succeeded`
  / `.failed` on the 2.x event bus).
- 2.x sessions keep their own agent and model, so a continuation is just the text.
- Re-reads the config on every completion, so a toggle or a hand edit applies immediately.
- Already-idle sessions are noticed at startup from the session list's busy/idle timestamps, but
  a burst only starts after you send a message of your own (see safety guards).

### Safety guards

- **A burst waits for you.** Starting opencode or switching EasyContinue on never injects into an
  already idle session — a conversation you have already finished stays finished. The burst
  "arms" when you send a message yourself (or was already armed by the turn running when you
  switched it on), and only then does idle trigger continuations.
- `max_consecutive` caps a burst of continuations; `0` means unlimited.
- The same assistant turn is never continued twice.
- **Escape/abort is respected.** An aborted turn (`session.execution.interrupted`) suppresses the
  next automatic continuation, so an explicit interruption is not overridden by a `continue`.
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
- A live status indicator appended to opencode's `prompt.footer.status` slot shows the state,
  the message, the remaining budget, and the cooldown.
- Turning it on never speaks for you: if the session is idle it waits for your next message, and
  if a turn is already running it continues when that turn finishes.

### Configuration

- Global and project config files, merged with the project file winning.
- `.json` beats a sibling `.jsonc`; the legacy `auto-continue.*` name is still read.
- Every value is validated and clamped, so a typo degrades to the default.
- The toggle writes only `enabled`, preserving every other key.
- A `.jsonc` is never rewritten (that would destroy comments); the toggle writes a sibling `.json`.

### Installer

- Copies the plugin to `<config>/plugins/easy-continue`.
- Registers it in **both** `opencode.json` (server half) and `cli.json` (TUI half).
- Carries your old `tui.json` settings into `cli.json` when opencode has not migrated them.
- Removes the legacy `opencode-auto-continue` plugin unless `--keep-legacy` is passed.
- Migrates `auto-continue.json` to `easycontinue.json`.
- Tolerates a UTF-8 BOM and JSONC comments in the config files.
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
// <config>/cli.json        -> the TUI half (slash command + status indicator)
{ "$schema": "https://opencode.ai/v2/cli.json", "plugins": ["./plugins/easy-continue"] }
```

Both are required. opencode's server runtime reads plugins from `opencode.json`, but the 2.x CLI/TUI
runtime reads them from `cli.json` (the `plugins` key; the older `tui.json` was folded into
`cli.json` by opencode's own migration). Listing the plugin only in `opencode.json` loads the
engine but silently omits the command and the indicator.

`.bak` copies are written before either file is touched. Preview with
`npm run install:local -- --dry-run`.

### The original plugin is removed for you

`opencode-auto-continue` injects the same message on the same completion event, so leaving it
enabled would double every continuation. The installer detects it in your plugin arrays and
removes it:

```
opencode.json   added "./plugins/easy-continue"
opencode.json   removed legacy plugin "opencode-auto-continue"
opencode.json   wrote ~/.config/opencode/opencode.json
cli.json        added "./plugins/easy-continue"
cli.json        wrote ~/.config/opencode/cli.json
```

Unrelated plugins and other config keys are left alone. Pass `--keep-legacy` if you want to keep
both (you'll get doubled continuations).

Your existing `~/.config/opencode/auto-continue.json` from the original plugin is **carried
forward**: the installer copies it to `easycontinue.json` (leaving the original in place), and the
plugin still reads the old name as a lower-precedence fallback. If it says `"enabled": true` then
EasyContinue starts enabled and the status line reads `● EC ON` on first launch.

<details>
<summary>Installing by hand</summary>

1. Copy the repo contents into `~/.config/opencode/plugins/easy-continue/` — at minimum `src/`,
   `package.json` and `tsconfig.json` (the last supplies `jsxImportSource` for `src/tui.tsx`).
2. Add `"./plugins/easy-continue"` to the `plugin` array in
   `~/.config/opencode/opencode.json` (server half) and to the `plugins` array in
   `~/.config/opencode/cli.json` (TUI half), and delete `"opencode-auto-continue"` from
   `opencode.json`.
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
the running server immediately. Turning it on never injects by itself: if the session is idle it
waits for your next message before the burst can fire. Turning it on also starts a new burst, so
a session that already hit
`max_consecutive` gets a fresh budget.

### Edit the config

`/editeasycontinueconfig` opens the config file in whatever app your OS associates with `.json` —
VS Code, Notepad, and so on. If the file does not exist yet it is created first, seeded with all
of your resolved settings, so there is always something complete to edit.

This is only a shortcut to the real file on disk: EasyContinue never edits it from inside the TUI.
Changes are picked up on the next session event.

### See the state

The indicator renders in the status area under the prompt input (`prompt.footer.status` slot):

```
  ● EC ON v0.3.0  Continue. Do n… · 2/5 left · 10s
```

```
  ○ EC OFF v0.3.0  /ec to enable
```

The label is deliberately terse (`EC`, not `EasyContinue`): the footer is one flex row shared with
opencode's own context/cost readout, and everything has to fit.

- `●` / `○` is the enabled state — success colour when on, muted when off.
- `Continue. Do n…` is the configured `message`, cut to 15 characters so a long directive cannot
  swamp the line.
- `2/5 left` is how many continuations the **current session** can still make before
  `max_consecutive` stops it, counted from that session's transcript. It reads `unlimited` when
  `max_consecutive` is `0`, and falls back to just the cap (`5 max`) on the home screen, where there
  is no session to measure.
- `10s` is the cooldown, and `x2` appears when `backoff_multiplier` is above `1`.

The indicator re-reads the config on every session event, so hand edits, `/easycontinue` and your
own messages all show up without a refresh.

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
the message that arms a burst does not start the clock, so the first continuation fires as soon as
the session goes idle. If a session goes idle again sooner than `cooldown_ms`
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
`opencode.json` (server, `plugin` array) and `cli.json` (TUI, `plugins` array) — each runtime then
resolves only its own entrypoint from `exports`, which is why one package can supply both halves
without them colliding. Each half default-exports the 2.x definition shape `{ id, setup }`.

**`src/server.js`** pumps `ctx.event.subscribe(...)` (an async iterable in 2.x) watching
`session.execution.started/succeeded/failed/interrupted`, and registers `ctx.session.hook("prompt")`
to watch your input — which also *arms* the burst, since a burst never fires before you have sent
a message yourself. On every completion it:

1. re-reads the config (so a toggle or a hand edit applies at once)
2. stops unless the burst is armed (a real user prompt since opencode started or since the plugin
   was switched back on)
3. skips subagent sessions when `skip_subagents` is set
4. loads the active transcript via `session.context()` and decides via `evaluateContinue()` in
   `src/shared.js`
5. re-checks that the session is still idle — the cooldown may have deferred us, and a session
   that started a new execution is never interrupted
6. injects the continuation with `ctx.session.prompt({ sessionID, text })` — the 2.x payload is
   flat; 2.x sessions keep their own agent and model, so nothing else needs replaying

Guards against runaway loops:

- a burst only fires once **you** have sent a message: starting opencode or switching the plugin
  on never injects into an already idle session (a turn already running when you switch it on
  counts as yours, so that one continues when it finishes)
- the transcript tail is scanned for consecutive `continue` messages; `max_consecutive` caps them
  and any real user message resets the count. Restarting opencode or switching the plugin back on
  also resets the count, so a fresh burst starts with a full budget
- the same assistant turn is never continued twice
- **pressing Escape aborts the turn** — `session.execution.interrupted` suppresses the next
  completion, and an assistant message carrying `MessageAbortedError` is refused — so an explicit
  interruption is never overridden by a `continue`
- the cooldown (optionally backed off) is enforced, with a deferred re-check rather than a blind
  sleep
- a message from **you** cancels any deferred continuation and restarts the cooldown, so a
  `continue` never lands alongside something you just sent (it also resets the backoff, since your
  message ends the current burst)
- per-session state is dropped on `session.deleted` and swept after an hour of silence
- the startup sweep notices sessions that were already idle before the server (re)started, using
  the `time.busy` / `time.idle` timestamps from `session.list` — it sets up their burst baseline
  but, since the burst is unarmed, never speaks until the user sends a message

**`src/tui.tsx`** registers `/easycontinue` and `/editeasycontinueconfig` through
`api.keymap.layer(...)` — a factory returning `{ mode: "global", commands: [...] }`, where each
command carries `slash: { name, aliases }` and `palette: true`. The `mode: "global"` matters: a
modeless layer defaults to the `base` mode, which is only active while nothing else has pushed a
keymap mode (dialogs, menus, the composer, and the slash-completion popup all push one), and an
inactive layer means the popup finds no match and swallows Enter, making slash input look dead.
The indicator is rendered by claiming the `prompt.footer.status` slot with `api.ui.slot(...)`.
The TUI never injects anything itself: switching EasyContinue on only writes the config and resets
the indicator's burst baseline, and the server half waits for the user's next message before the
burst can fire. The config command is just
a shortcut: it resolves the write-target file, seeds it with the resolved settings if missing, and
hands it to your OS.

**`src/shared.js`** holds the config reader/writer and the pure decision logic used by both
halves, which is what keeps them in agreement without any IPC.

### Prompt caching

EasyContinue never touches the system prompt or the start of the transcript. It only appends a
user message when a session goes idle, so updating the plugin does not invalidate the provider's
prompt cache. If a cache miss happens after an opencode upgrade, it comes from opencode's own
system prompt or version change, not from this plugin.

## Development

```bash
npm test              # helpers, config precedence, the decision engine, the server hooks, module shapes
npm run test:tui      # drives the real TUI plugin against stubbed renderer modules
npm run test:e2e      # installs into a throwaway profile and continues a real opencode session
npm run test:reenable # checks that re-enabling and restarting reset the continuation counter
```

`npm run test:tui` transpiles `src/tui.tsx` with esbuild (fetched via `npx`, so it needs network
access the first time) and executes it against stand-ins for `solid-js` and
`@opentui/solid/jsx-runtime`.

`npm run test:e2e` and `npm run test:reenable` need `opencode` on `PATH` and network access to a
free model. Each builds an isolated profile under `.test-profile` (gitignored and removed on exit),
runs the real installer, and starts `opencode serve`. `test:e2e` sends one prompt and verifies that
the server half injects exactly two continuations (the configured `max_consecutive`) and then stops.
`test:reenable` runs out of continuations, then verifies that disabling/re-enabling and restarting
the server each start a fresh burst. The default model is `opencode/deepseek-v4.1-flash-free`;
override it with `E2E_MODEL` (and `E2E_PORT`, or `E2E_PROFILE` for `test:e2e`). Self-hosted
providers can be tested by copying their provider block from your real opencode config at runtime —
nothing secret is stored in the repo.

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
- `tui ready: /easycontinue registered, prompt.footer.status slot mounted` → the command and
  indicator loaded (listed in `cli.json`).

If you only see `server ready`, the plugin is missing from `cli.json` (its key is `plugins`,
plural). Re-run the installer.

**The command does not appear.** Restart opencode after installing — plugins load at startup.
Check that `./plugins/easy-continue` is in the `plugins` array of **`cli.json`** (not just the
`plugin` array of `opencode.json`).

**Typing `/easycontinue` does nothing — no toast, no error.** That is the signature of the
command not being *reachable* in the TUI keymap: the slash-completion popup opens, finds no
match, and eats Enter. Both causes are plugin-authoring bugs the current version fixes — the
layer must be registered with `mode: "global"`, and command IDs must be unique (another plugin
registering `easy-continue.toggle` shadows the real command). If you hit this, check for a
second plugin registering the same IDs, and make sure you are on a build that registers the
layer in global mode. You can confirm reachability from any other TUI plugin with
`api.keymap.commands()`.

**The status indicator is missing.** It renders in the prompt footer's status row, sharing that
flex row with opencode's own content. The indicator truncates rather than displacing anything, but
on an extremely narrow terminal even its short fixed label can push it off. The command still works
without the indicator.

**The context/cost readout in the bottom right disappeared.** That readout is opencode's own
built-in `opencode.prompt.footer` plugin (`101.3k (39%) · 99.9% cache · ctrl+p commands`), not
part of EasyContinue, and it never appears in the sidebar below about 120 columns. Slots render
as bare fragments, so every contribution to `prompt.footer` / `prompt.footer.status` is a sibling
in one flex row — a plugin box with `width: 100%` and `flexShrink: 0` evicts the built-in readout,
because that readout is itself non-shrinking when visible. If your fork of this plugin (or another
footer plugin) does that, make the box shrinkable with a truncating tail and the readout returns.

**It continues too often.** Lower `max_consecutive`, raise `cooldown_ms`, or set
`backoff_multiplier` to `2`.

**It stops too early.** `max_consecutive` is counted from the transcript. If your agent ends
turns by writing `continue` itself, or you keep typing it by hand, the count looks higher than
it is — change `message` to something distinctive like `"keep going"`. Restarting opencode or
toggling EasyContinue off and on starts a new burst with a full budget.

**It continued after I pressed Escape.** This should not happen: the plugin suppresses the
completion that follows a `session.execution.interrupted` event, and also checks the last assistant
message for `MessageAbortedError`. If you see it, check that the server half is actually loaded
(`server ready` in the log) and that you are on a build that includes the abort guard.

**The installer says it cannot parse `opencode.json`.** Older builds used `JSON.parse` directly
and failed on a UTF-8 BOM or JSONC comments. The current installer strips both before parsing and
preserves the BOM on write. Re-run `npm run install:local`.

**Two plugins are fighting.** If you installed with `--keep-legacy`, both plugins are still active.
Re-run `npm run install:local` without the flag to remove the old one.

## License

[MIT](LICENSE)
