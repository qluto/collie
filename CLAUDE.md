# CLAUDE.md

collie is an unattended-work box for coding-agent sessions (Claude Code by
default; OpenAI Codex CLI and Google Antigravity CLI per task) on
[Herdr](https://herdr.dev): toss tasks in by day (a task in collie means "this
runs without me"), the dispatcher burns leftover token quota at night
(presence × limits × burn-down), harvest the results in the morning (approve /
answer questions / retry). Monorepo (bun workspaces): `packages/core` (store,
herdr socket client, quota), `packages/cli` (single `collie` bin: task
commands, dispatcher, hooks), `packages/tui` (Ink: task list + config).

## Commands

```sh
bun install
bun test                  # full suite; must stay green
bunx tsc --noEmit         # typecheck (strict)
bun packages/cli/src/index.ts <cmd>   # run the CLI from source
collie doctor             # env sanity (herdr socket, claude, ccusage)
```

## ⚠ Live system — isolate your tests

A real launchd dispatcher (`com.qluto.collie.dispatcher`) runs against
`~/.collie` on this machine. **Never point tests at the real data dir**: set
`COLLIE_HOME` to a temp dir in every test/manual experiment (all paths resolve
through `core/src/paths.ts`). Other useful env: `COLLIE_DEBUG=1` (raw socket
frames), `COLLIE_CCUSAGE_BIN` (fixture script instead of real ccusage).

## Architecture (follow the data)

1. Tasks are markdown files in `$COLLIE_HOME/tasks/<id>.md` — YAML frontmatter
   (status machine: queued/running/blocked/review/done/failed; created tasks
   are always queued, `done` moves the file to `tasks/archive/` under the same
   lock, cancelling a queued task deletes it) + body = prompt. ALL mutations go
   through `core/src/store.ts` (global lockfile + atomic tmp-rename + rev
   counter). Never write task files directly. Legacy files parse leniently:
   `status: backlog` reads as queued, a `defer:` line is dropped on next write.
2. The dispatcher (`cli/src/dispatcher/`) ticks every 30s: reconcile against
   `agent.list` → watchdog (idle timeout, limit scrape, question scrape) →
   gates (schedule window → presence post-process → WIP (running only) →
   asking_limit → `modeAdmits` → per-PROVIDER quota: claude candidates face
   quota.json blockedUntil + `limitsAllow` incl. burn-down in
   `core/src/quota/gate.ts`, codex/agy only their own `agentBlockedUntil`) →
   dispatch: make the workspace
   (worktree.create, or workspace.create for a non-worktree task) → make the
   pane that carries the task's cwd AND env (`tab.create`, or the root pane
   `workspace.create` already handed back) → agent.start (`kind` from the
   adapter) into it → wait for `interactive_ready` (answering the adapter's
   known startup dialogs, cursor-aware — see Multi-agent tasks) →
   agent.prompt the one-line prompt pointer → transition to running LAST (crash
   safety; half-spawned panes are adopted via the session-start hook — claude
   and pi only in practice, see Multi-agent tasks).
3. Spawned sessions get hooks that call back into `collie hook <name>` —
   claude via a generated `--settings` file, codex via inline `-c hooks.*`;
   agy gets none (see below). Task identity rides env `COLLIE_TASK_ID`, pane
   identity `HERDR_PANE_ID`. Completion = the session runs
   `collie task complete <id>` (pre-allowed in every agent's generated
   permissions; the prompt footer is shared) → review; a human promotes to
   done in the TUI.

## Herdr wire facts (0.8.0 live-probed 2026-08-11, protocol 19; 0.9.0 re-probed 2026-09-11)

**`herdr --skill` prints herdr's own agent-facing manual and `herdr <group>`
(no subcommand) prints that group's exact syntax — read those before guessing.
The CLI and the wire are NOT the same surface: `pane run` exists in the CLI,
`pane.run` does not exist on the wire.**

- Newline-JSON over `~/.config/herdr/herdr.sock`. Error frames could LOSE the
  request id on 0.7.1 → never multiplex; `HerdrClient.request` = one connection
  per call, `subscribe` = dedicated connection per pane. Subscribe BEFORE
  acting. (Not re-tested on 0.8.0; the rule costs nothing.)
- `agent.start` = `{name, kind, pane_id, args?, timeout_ms?}` and **creates no
  layout**: it adopts an EXISTING shell pane. `cwd`/`env`/`argv` are gone from
  the call — cwd and env are properties of the pane you make first
  (`workspace.create`, `tab.create` and `pane.split` all take `cwd` + `env`;
  **`worktree.create` takes neither**), and native claude flags ride in `args`.
  Unknown fields are still silently ignored, so a stale call shape is dropped
  without a word rather than erroring.
- Two things `agent.start` does NOT do, both learned the hard way:
  1. It refuses a pane whose login shell has not reached its prompt yet —
     `agent_pane_busy: not an available shell`. A fat zshrc takes a second, so
     dispatch RETRIES rather than guessing a delay. Its cousin (0.9.5, live
     2026-11-28): agent.start TYPES the launch command into that shell, and
     until zsh's line editor is up the tty is canonical with a 1024-byte line
     limit — a longer line is refused as `agent_start_input_failed` ("wait
     for the shell prompt and retry"). Also retried (`START_RETRYABLE`), and
     every adapter keeps its line short anyway: `agents.test.ts` pins each
     under 1000 bytes with 150-char paths.
  2. It returns as soon as the launch is under way, NOT when the agent is
     usable: for a few seconds there is no named agent at all and
     `agent.prompt` answers `agent_not_ready: not an active named agent`.
- Readiness is `agent.get` reporting `interactive_ready: true` on a record
  whose `name` is ours — never `agent_status`, which is screen-scraped and
  reads `idle` for a pane that merely holds an idle SHELL. (The full record
  also carries `agent` = the kind, `state_change_seq`, cwd/foreground_cwd.)
- `agent.prompt {target, text, wait?, until?, timeout_ms?}` EXISTS now and
  "atomically submits text and encoded Enter while honoring the pane's live
  bracketed-paste mode" — it replaces send → verify-echo → `pane.send_keys
  Enter`. `wait` settles on the first `idle`/`done`/`blocked`; a prompt that
  produces no lifecycle change within 5s answers `agent_prompt_stalled`.
- Blocking waits are implemented (they were `not_implemented` on 0.7.1):
  `agent.wait {target, until?[], timeout_ms?}`, `pane.wait_for_output`
  (`match` is an internally-tagged enum, not a bare string), `events.wait`
  (requires `match_event`). The dispatcher's 2s poll loops predate them.
- `pane.send_input` (what the CLI's `pane run` calls) TYPES into a pane that
  holds no agent; it does NOT submit. A trailing `\n` in `text` submits only
  once the shell has settled — a pane seconds old swallows it and the command
  sits at the prompt forever — so type, then `pane.send_keys {keys: ["enter"]}`,
  the same split the answer flow uses. `agent.send` likewise does NOT press
  Enter, and pane text still hard-wraps → compare whitespace-stripped.
- `pane.read` REQUIRES `source` (`visible`|`recent`|`recent-unwrapped`) and
  answers `{read: {text, …}}` — the text is a level down, and omitting `source`
  is an `invalid_request` error, not a default.
- Closing a workspace's LAST pane closes the workspace with it, so `pane.close`
  is all a teardown needs: it reclaims a workspace collie made and leaves alone
  one a human has moved into. No ownership bookkeeping required.
- `pane.focus {pane_id}` exists now; `agent.focus {target}` still works and is
  what the TUI's jump uses.
- Agent status is screen-scraped and NOT truth: boot spinner reads "working",
  the folder-trust dialog reads "blocked" (dispatcher auto-confirms it),
  `unknown` means "present but unclassified", never "finished". `idle` means
  ready AND its tab has been seen; `done` is that same idle state after unseen
  background work. **Reads over the CLI/API do not mark a tab seen — a focus
  command does**, so the TUI's jump is what erases `done`, not its polling.
- Agent names match `[a-z][a-z0-9_-]{0,31}`, must be unique among LIVE agents,
  and are released when the agent exits — collie's task ids satisfy the
  pattern, and a surviving pane is still what makes a retry hit
  `agent_name_taken`.
- Pane ids are workspace-qualified (`w1:p1`) and are NOT reused; a pane moved
  to another workspace gets a NEW id (`pane.move` answers both).
- `worktree.create` returns a full workspace + root pane; spawn into that
  workspace. Retry path: `worktree.open`, then agents-scan fallback. Never
  close the root pane from the `worktree.open` path — that workspace may
  already be a human's.
- Sidebar decoration uses `pane.report_metadata` ONLY (with persisted seq) —
  `pane.report_agent` would feed back into the agent_status we read. Its real
  field set is `{pane_id, source, agent?, applies_to_source?, title?,
  display_agent?, state_labels?, tokens?, seq?, ttl_ms?}`; collie sends `title`
  plus `tokens: {task, status, pr}`, which a sidebar layout references as
  `$task`/`$status`/`$pr` (`[ui.sidebar.agents.rows_by_agent]`). The reporter is
  `reportTaskMetadata` in core, NOT the dispatcher: `collie task complete` is
  what ends a run on the normal path, and a dispatcher-private helper left that
  row saying "running" forever. A token whose
  value is `null` is CLEARED, which is how a task with no PR erases a previous
  one's number. There is no `custom_status` field and there never was on 0.8+:
  unknown fields are dropped without a word, so collie reported a status line
  into the void for months. `pane.get` reads both back (`pane.title`,
  `pane.tokens`). Sidebar tokens cannot be links — the PR URL is clickable in
  the TUI's Detail view instead (OSC 8, which herdr makes cmd+clickable), and
  the escape bytes are added AFTER `truncateToWidth`, which would otherwise
  count them as cells.
- Popups (new in 0.8.0): `[[keys.command]] type = "popup"` opens a
  session-modal terminal without touching the tab layout, sized in cells or
  percentages, inheriting the calling pane's cwd. One per session
  (`popup already open`), and `popup.close` names no id — which is why only
  `collie new --popup`, the process that knows it IS the popup, calls it.

## Multi-agent tasks (claude | codex | agy | pi | hermes; live-probed 2026-11-28)

herdr 0.9.5, claude 2.1.332, codex 0.172.0, agy 1.5.18, pi 1.7.0,
hermes 0.23.3.

- A task's `agent` (default `defaults.agent`, legacy files = claude) picks a
  row of `AGENTS` in `core/src/agents.ts`: herdr kind, `launch()` (pure:
  resolved paths in, `{args, env, files}` out — `launchFor` in dispatch.ts
  does the git calls), dialog rules, `resumeCommand`, limit detector, and
  the `hooks` / `reportsBlocked` / `anthropicQuota` capability flags that
  everything else reads instead of asking "is this claude". The launch plan is
  built AFTER the worktree and post_create and BEFORE the pane, because the
  pane is born with its env and agy's comes from the plan.
- `defaults.agent_choices` shapes ONLY the new-task form's agent row (which,
  in which order); `task add --agent`, Linear and `defaults.agent` take any
  kind. A default outside the choices is legal — the form then starts on the
  first choice, and the Config tab says so.
- `defaults.model` / `model_choices` / `permission_mode` and a task's
  `claudeArgs` are CLAUDE's. Other agents read `[agents.<kind>]`; store.ts
  scopes the model default per agent (`defaultModelFor`) — `-m opus` kills a
  codex launch.
- **Startup dialogs are answered cursor-aware, never with a bare Enter.**
  claude 2.1.332's folder-trust dialog opens with `❯` on "No, exit", ABOVE
  "Yes, I trust this folder"; the old blind Enter made claude exit ("didn't
  start because this folder isn't trusted"). `resolveDialog` (pure, tested on
  raw captures in `core/test/fixtures/dialogs/`) answers only when a rule's
  markers are on screen, every option label is on exactly one line, and one
  of them carries the cursor glyph; then it sends Up/Down by the delta plus
  Enter. An Enter sent before the dialog has drawn is swallowed — the dialog
  appears 1–2s AFTER `agent.start` returns `launch_pending`, which is why this
  lives in the readiness loop. Key names: `Down`/`Enter` probed live; `Up` by
  analogy, unprobed.
- codex runs `-a never -s workspace-write` with
  `sandbox_workspace_write.network_access=true` and `--add-dir` for
  COLLIE_HOME, the repo's git common dir AND, in a worktree, the worktree's
  own git dir (`.git/worktrees/<wt>`, where index.lock lives — commits fail
  without it). `check_for_update_on_startup=false` because the update prompt
  must NEVER be answered "Update now" (the rule targets Skip as a backstop);
  `--dangerously-bypass-hook-trust` because the inline hooks otherwise raise a
  "Hooks need review" prompt. collie's identity env
  (COLLIE_TASK_ID, an overridden COLLIE_HOME) rides
  `-c shell_environment_policy.set.<K>=…`: codex hands its commands only what
  that policy lets through, and a user config with `inherit = "core"` strips
  COLLIE_HOME — `task complete` then reads the wrong store ("no such task",
  live) while hooks, which get the full pane env, work and hide it. Trusting a folder persists per REPO into
  `~/.codex/config.toml` (worktrees of it are covered) — approved by the user.
  codex hooks: SessionStart fires on the FIRST TURN, not at launch; there is
  no Notification event (PermissionRequest is silent under `-a never`), so
  codex's blocked state and heartbeat come from herdr and only SessionStart /
  Stop / SessionEnd are wired. They are ONE `-c hooks={…}` whose entries all
  run `"$COLLIE_HOOK"` — a `runs/<id>/hook` wrapper (`exec <bun> <index.ts>
  hook "$@"`) named in the pane env — and `collie hook` with no name reads the
  event from the payload's `hook_event_name`. Absolute bun + index.ts per
  entry blew the 1024-byte line (see agent.start above). The `$VAR` needs
  codex to run hook commands through a shell — its binary wraps them in an
  `sh` read/printf pipeline, not live-probed; without it the hooks fail and
  herdr's signals still carry the task.
  `agent.prompt --wait` returned `done` early for codex — never use it as
  completion.
- agy cannot take per-session hooks (only a checkout-local
  `.agents/hooks.json`, which would land in the user's repo), so it runs
  hookless and `dispatcher/signals.ts` stands in: herdr's `agent_session`
  (kind `id`, after the first turn) → `run.sessionId`; herdr `working` →
  throttled heartbeat (for every agent); herdr `blocked` → task blocked and
  back to running on working/idle/done (not `unknown`) for any agent with
  `reportsBlocked: false`. agy runs `--mode auto --settings
  runs/<id>/agy-settings.json` with `AGY_CLI_DISABLE_AUTO_UPDATE=1`: the
  file trusts the cwd and grants `write_file` (COLLIE_HOME, git common dir),
  `read_file` (collie checkout, the bun binary — unmounted paths are invisible
  and bun dies EPERM), `command(<bun> <index.ts> task)` and one `read_url` per
  `allow_hosts` entry (network is per host). NEVER `--add-dir` (agy then runs
  commands in that dir, not the cwd) and never `--dangerously-skip-permissions`.
- Quota is per provider. Anthropic's limits, ccusage and quota.json
  `blockedUntil` gate claude candidates only; a claude-dry night still
  dispatches codex/agy. A codex/agy limit hit writes
  `agentBlockedUntil.<kind>` (merged, lenient read) from the printed time, else
  `AGENT_LIMIT_BACKOFF_MIN` (60). Start-now is held only by its own
  provider's block. A limit requeue closes the pane (agent names are the task
  id) and burns no attempt.
- pi has NO approval system and NO sandbox: `--no-approve` only means
  trust-gated project files (.pi/ extensions and settings) are ignored rather
  than asked about, and commands get the pane env unfiltered. Its hooks are an
  EXTENSION collie writes per task (`runs/<id>/collie-pi-ext.ts`, loaded with
  `-e` via jiti): session_start (at STARTUP, before the prompt) →
  session-start, agent_settled (final idle — `agent_end` is not, pi may still
  retry or compact) → stop, tool_execution_end → post-tool-use,
  session_shutdown → session-end. Each handler spawns the wrapper detached
  with `{session_id: ctx.sessionManager.getSessionId(), hook_event_name}` and
  swallows everything — it runs inside pi's event loop. herdr gives pi no
  agent_session; the extension is the session id's only source. `PI_OFFLINE=1`
  stops the startup version check. No fixed limit phrase → `detectLimit` null.
- hermes NEEDS a per-task `HERMES_HOME` (`runs/<id>/hermes-home`): it runs
  tools and hooks in a gateway daemon per home, and that daemon keeps the env
  of whichever launch started it — a shared home handed one task's commands
  another pane's COLLIE_HOME ("no such task") and a dead pane's HERDR_PANE_ID.
  The home links the user's `~/.hermes/.env`, `auth.json` and the
  `herdr-agent-state` plugin (what makes herdr report its agent_session), and
  gets a generated `config.yaml`: the user's own `model:` block copied
  verbatim (`-m` names a model but not its provider/base_url), hooks with an
  explicit collie name each, `hooks_auto_accept`, telemetry off (its "Help
  improve Hermes?" prompt blocks startup), and
  `terminal.client_env_passthrough` for COLLIE_* / HERDR_PANE_ID (the daemon
  hands commands only those). `on_session_end` is NOT wired: its payload
  carries turn_id/turn_exit_reason and it fired with the turn's post_llm_call,
  so as session-end it would requeue a live task. hermes's wrapper unsets
  HERDR_PANE_ID: a retry reuses the home and possibly the first attempt's
  daemon, whose env names the dead pane, and session-start would write it into
  run.paneId (→ requeued as pane_exited); the dispatcher records the pane
  itself. Observed once in a probe home: hermes rewrote that config.yaml (with
  a .bak) and left a `.env.bak-*` COPY of the linked `.env` beside it — assume
  the runs dir can hold a copy of the user's hermes secrets. Resume needs the
  same home (`HERMES_HOME=… hermes --resume <id>`), so nothing may clean up
  runs/<id> while `o` is expected to work. `HERDR_AGENT=hermes` is set in the
  pane env because the user's `hermes` may be a shell function that sets it.
- pi and hermes report `interactive_ready: true` WHILE a blocking dialog is
  still on screen, so the readiness loop resolves dialogs BEFORE accepting
  ready, and after the settle sleep the screen is checked once more. And
  `agent.prompt` answering `agent_prompted` is not proof: hermes swallowed its
  first prompt — once with no trace, once SHOWN and then wiped by its late
  init (the screen afterwards held only the `❯ Type / to browse commands…`
  placeholder), and it reports ready while its banner is still rendering.
  Hence `promptSettleMs` per adapter (hermes 8s) and `promptTaken`: within 10s
  herdr must read the agent `working`, or the screen must show `<id>/prompt.md`
  (whitespace-stripped) AND still show it `confirmMs` (4s) later in a deep
  `recent` read; otherwise the prompt is sent ONCE more — never a third time.
  Text that persists is never re-typed (a second agent.prompt is a second
  task) — but hermes also left it sitting UNSUBMITTED in its input (paste
  landed, Enter swallowed). So when herdr is not reading `working` and the
  needle's last occurrence lies in the bottom 8 non-empty lines
  (`needleInInput` — a submitted message has the agent's output below it), one
  bare `pane.send_keys Enter` goes in (checked, up to 3 — see below); Enter on
  an empty input is harmless. `done`/`blocked` are not evidence (an
  unfocused tab reads done; a startup dialog reads blocked). And for hermes
  `working` is no evidence at all: herdr 0.9.5 reads its agent_status `idle`
  the whole time it works, so its blocked/heartbeat signals from herdr are
  inert too — its hooks carry it. Nor is its status line a ready marker: the
  `☤ <model> · ctx --` placeholders only change after the first turn.
- **herdr's `interactive_ready` is not "the agent reads keys"** (live,
  hermes 2026-12-11): a hermes on a fresh HERMES_HOME reports ready at once,
  then spends ~15-20s preparing its runtime with the tty still canonical +
  ICRNL. A prompt sent then is echoed by the KERNEL (it looks like it is in
  the input box) and its CR becomes LF, which hermes reads as Ctrl+J = insert
  newline — the text sat unsent, or was flushed when hermes went raw. So
  dispatch waits (`awaitRawTty`, bounded by `rawTtyMs`, unknown = go) until
  `/bin/stty -f <pane tty>` reads `-icanon` before the prompt and before every
  bare Enter; the tty comes from `pane.process_info`'s `shell_pid`. A prompt
  still in the input gets at most `ENTER_ATTEMPTS` (3) checked Enters, then
  the task is BLOCKED with `UNSENT_PROMPT_QUESTION` — never re-typed. Where
  the adapter names a `submitLog` (hermes: `hermes-home/.hermes_history`,
  appended on submit), growth past its pre-prompt size is the proof of
  submission; the screen only suggests it. A blocked task carrying a
  question is not herdr's, so `followBlocked` ends it only on `working`
  (herdr reads hermes idle throughout); the stop hook ends it too.
- Half-spawn adoption needs a session-start hook that records `run.paneId`
  before the prompt: claude and pi have one; codex's SessionStart fires only on
  the first turn, agy has none, and hermes's on_session_start timing is
  unprobed. A dispatcher crash mid-dispatch therefore leaves such an orphan
  holding the task-id agent name, and the retry burns an attempt on
  `agent_name_taken`. Known gap.
- Never reuse a pane after an agent exited in it (bracketed-paste garbage);
  every dispatch makes a fresh pane. `o` runs `resumeCommand(task)` plain — a
  human is present, so none of the unattended launch flags.

## Quota: real percentages, not token estimates

- The gate reads Anthropic's OWN utilization from `GET /api/oauth/usage` — the
  numbers claude's `/usage` panel shows. Parse `limits[]` (`group` ∈
  session|weekly, `percent`); the sibling top-level keys are internal codenames
  (`tangelo`, `iguana_necktie`, `nimbus_quill`…) that will churn.
- **Undocumented endpoint** — treat it as best-effort: `readLimits()` returning
  null falls the gate back to the ccusage token math, which is why
  `block_budget_tokens` and `size_estimate_tokens` still exist.
- Auth: the LIVE oauth token is in the macOS Keychain (`security
  find-generic-password -s "Claude Code-credentials"`);
  `~/.claude/.credentials.json` goes stale. collie only READS it — never
  refresh, that rotates the user's credentials and can log them out. An expired
  token means "unavailable", not "re-auth".
- Fetched at most every 10min and cached to `$COLLIE_HOME/limits.json` so the
  30s dispatcher tick and the TUI share one call. `refreshLimits()` (async, top
  of the tick) writes it; `readLimits()` (sync) is what the gate reads.
- `fraction_full` / `fraction_conservative` are caps on the session percentage;
  there is deliberately no per-size percentage estimate (it would be another
  uncalibrated guess), so a task can cross the cap mid-run — the limit-hit
  scraper catches that and requeues without burning an attempt.
  (`forecast.session_pct_per_task` exists but is display-only: it turns header
  headroom into "≈N tasks", it never gates.)
- **Burn-down** (`[quota.burn_down]`, default on): session headroom is
  use-it-or-lose-it, so within `window_min` of `sessionResetsAt` a full window
  spends up to `burn_down.fraction` (max()-ed — only ever raises). Gate and
  forecast header share `effectiveSessionFraction` so the header can never
  promise headroom the gate refuses. ccusage fallback path has no reset time
  and never burns.
- **Presence** (`[presence]`, default OFF): post-processes the schedule mode,
  never replaces it. Present (input idle < threshold, or a working non-collie
  agent when `respect_other_agents`) caps the mode at `when_present` (default
  `paused`) — a CEILING on every window, not a rewrite of `full` alone: capping
  only full left presence inert through the whole working day, which is when
  there is a human to respect. A non-binding cap still reports itself
  (`presence: human at keyboard (already conservative)`) so "on but inert" is
  distinguishable from "off". Absent + `absent_upgrade` lifts conservative →
  full; paused never upgrades; a failed ioreg probe is "unknown" — it changes
  no mode but SAYS so (`presence: input probe unavailable`), because presence
  that silently never fires is indistinguishable from presence being off, which
  is how a PATH-less probe hid for a week. **ioreg is spawned as
  `/usr/sbin/ioreg`, absolutely**: it lives in `/usr/sbin`, which a login shell
  has and launchd's plist PATH did not, so the dispatcher read every human at
  the keyboard as "unknown" while `collie doctor` — run from a terminal —
  reported the probe healthy. Any subprocess the dispatcher spawns has that
  same exposure; don't trust a bare command name there.

## Linear import (external system, own clock)

- `[linear]`, default OFF, and off is the only safe default: collie must never
  start reaching a third-party API because a config template grew a section.
  Issues carrying `label` become queued tasks. Runs at the TOP of the tick like
  `refreshLimits`, but throttles itself to `poll_interval_min` (minutes, not
  the 30s tick — someone else's API never agreed to collie's heartbeat).
- The API key is read from the macOS Keychain (`collie-linear`), NEVER from
  config.toml: the Config tab renders that file in full. `COLLIE_LINEAR_API_KEY`
  overrides it for tests. Personal API keys go in `Authorization` VERBATIM — no
  `Bearer` prefix. Read-only on the credential, same rule as claude's.
- `linear/plan.ts` is pure and holds every decision; `linear/api.ts` is the only
  thing that talks GraphQL, and `COLLIE_LINEAR_API_URL` points it at a fake.
  That split is deliberate: the live API shape is the one thing tests cannot
  pin, so nothing that *decides* anything is allowed to live behind it. Only
  `completedAt`/`canceledAt` are filtered server-side; "is this state already
  under way" is decided client-side, where it is tested.
- **Only issues ASSIGNED to the API key's own user are collected**
  (`assignee = "me"`, the default; `"any"` opts out). A whole team can share
  one board and one marker label, and without this every machine would race for
  every labelled issue. The issues query asks for TWO aliased connections in
  one round trip (live-probed 2026-08-13): `mine`, filtered server-side by
  `assignee: { isMe: { eq: true } }`, is what actually runs — a shared team
  board cannot crowd your own issues out of the `first: 50` window — and `all`,
  the same label without the assignee filter, exists so an issue you labelled
  and forgot to assign is still SEEN and skipped WITH A REASON rather than
  silently absent, which is the failure this integration has been bitten by
  twice. Collection is therefore exact; the diagnostic is best-effort (a very
  large shared board can push a stranger's issue out of `all`). The truncation
  warning tracks `mine`, the set that decides what runs.
- **Which repo an issue is about is a CHAIN, not a mapping**: a repo label,
  then the project name, then the team key — and at each rung the name
  is looked up in `[linear.repos]` first, then matched by directory name
  against the checkouts under `[repos] roots` (the list collie already has for
  the new-task picker). A Linear project named like its repo needs no config at
  all. One workspace is not one repo and often one TEAM is not either, which is
  what a flat team->repo table got wrong. Two deliberate asymmetries: a `repo:`
  label that resolves to nothing STOPS the chain (it is an instruction naming a
  repo; falling through would ship the work somewhere else), while an unmapped
  project falls through to the team (it is only how the board is organised).
  Every import reports `via <rung>` so a fallback is never invisible.
- **A Linear label GROUP is how a person actually spells "which repo"**, and
  the API hides it: a child of the group `repo` comes back as
  `{name: "myapp", parent: {name: "repo"}}` — the group name is NOWHERE in the
  child's own name, so prefix-matching `repo:` can never see it (live-probed
  2026-08-12, and it is why the first real sync collected nothing).
  `repo_label_group` reads the parent; `repo_label_prefix` keeps the flat
  `repo:myapp` spelling working for workspaces without groups. Either may be
  "" to switch that spelling off.
- **A skipped issue always says why** (`no repo for OPS — add it to …`,
  `state "In Progress" is already under way`). An issue labelled for collie
  that quietly never becomes a task is the failure someone burns an evening on,
  and `collie linear sync --dry-run` is the whole plan without writing anything.
- **Linear is told nothing at import time.** Importing only means the issue
  reached the QUEUE, where it may sit all evening behind presence, WIP or the
  quota gate; an issue in "In Progress" while nothing runs is the board telling
  a lie. `announceStart` fires from the dispatcher AFTER the transition to
  running, re-READING the issue first (the import snapshot is hours old and
  someone may have moved it). It is best-effort behind its own catch: the
  session is already up and a third-party API must never be able to unmake it.
- Two lines of dedup, in this order: the ledger (`linear.json`, issue id ->
  task id, written per task so a crash cannot duplicate) and, behind it,
  Linear's own board — a task that has RUN left its issue in a `started` state,
  and started states are not import candidates. Between import and dispatch
  only the ledger and the working set's `origin` cover the issue, which is
  exactly the window in which the task still exists to be found.
  The task's `origin` field is the record the ledger caches; a lost ledger is
  re-derived from the working set and costs at worst a re-import of issues
  Linear also still calls unstarted.
- The write-back is BEST-EFFORT and must never cost the import: state move and
  comment failures become warnings on a task that already exists. An API outage
  throws, but the poll clock still advances — otherwise a failure turns into a
  call every 30 seconds for the rest of the night — and the dispatcher logs it
  once, not once per tick (`ctx.lastLinearError`).
- Task fields that come from outside get no special casing: `origin` is in
  `FRONTMATTER_KEYS`, is optional, and the TUI shows `origin.ref` on the card.

## Updates and code drift (collie's own code)

- Installation = this git checkout (`installRoot()`, core/src → repo root;
  `COLLIE_INSTALL_ROOT` for tests). Version = `git describe --tags` from HEAD;
  releases are plain `vX.Y.Z` tags (pre-releases are never offered).
- **The dispatcher loads its code once; hooks and the CLI load fresh source per
  call.** After a pull the two disagree silently, so `dispatcher.json` carries
  the boot `commit` and, at the END of a tick (after `writeState` — never
  mid-dispatch), `decideDrift` (pure, core/install.ts) compares it with HEAD on
  disk. It restarts ONLY under launchd (`XPC_SERVICE_NAME` = the label, which
  is why `DISPATCHER_LABEL` lives in core) and ONLY when the same new HEAD was
  also seen the previous tick: `git pull` + `bun install` is several steps, and
  restarting into the middle boots a half-updated tree. The exit goes through
  the normal stop path, non-zero, so KeepAlive brings it back. A manual
  `dispatcher run` / `--once` has nobody to restart it: it logs the drift once
  and keeps running. Do not try to fake launchd by exporting `XPC_SERVICE_NAME`: libxpc
  aborts (SIGTRAP, exit 133) any process that carries it outside launchd —
  `runDispatcher({launchd: true})` is the test seam.
- The update check is `git ls-remote --tags --refs origin` and nothing else —
  it writes no refs, fetches nothing, touches no checkout. Once per 24h, cached
  in `update.json` (shared with TUI/doctor), clock advances on failure, never
  throws; `GIT_TERMINAL_PROMPT=0` + `ssh -o BatchMode=yes` because a 3am
  passphrase prompt would hang the tick; git is `/usr/bin/git` (`gitBin()`),
  not a bare name. Between network checks the local half (`commit`, `current`,
  `dev`) is re-derived EVERY call, not keyed on HEAD: a tag fetched after the
  commit it names changes `current` with HEAD unmoved, and a HEAD-only key
  kept announcing an update already installed (live 2026-12-12). Readers ignore a check whose `commit` is not the
  HEAD on disk. Notices are suppressed on a dev checkout (non-default branch or
  tracked changes). Decisions live in pure functions in core/update.ts.
- **Never auto-update code unattended.** Only `collie update`, run by a human,
  moves the checkout (`fetch --tags` + `merge --ff-only <tag>`), and it refuses
  on tracked changes, a non-default branch, or `running` tasks (`--now`): their
  hooks would switch code mid-session.
- A new config section MUST be called out in CHANGELOG.md — `loadConfig` never
  adds sections to an existing config.toml. `missingConfigSections` (core
  config.ts) is what `collie update` and doctor use to name them.

## Non-obvious invariants

- **A task's repo is checked when it is CREATED, never only at dispatch**
  (`repoProblem` in core/repos.ts: exists, is a directory, has a `.git` —
  which may be a FILE, since a worktree checkout is a fine place to work).
  `createTask` is the one funnel every entry point goes through — CLI, TUI,
  popup, Linear import — so the check lives there and nothing can reach the
  queue that the dispatcher will only choke on at 2am, after burning its
  attempts, with the human finding out next morning. Entry points check EARLY
  as well, and that is not redundancy but timing: the capture form refuses to
  leave the repo field (`checkRepo`, injectable so the view renders without a
  filesystem), and `task add` checks before `$EDITOR` — nobody should write a
  prompt that a typo'd path was always going to throw away. Emptiness is
  checked BEFORE `path.resolve`, which turns "" into the process's cwd; the
  stored path is absolute so `~`, `.` and the real path are one repo to
  everything that later groups by it. The importer turns the same check into a
  reported `skip`, since an unattended path must never throw mid-run.
- **A worktree's base is resolved at DISPATCH, never at creation**: the whole
  value of forking from `origin/<default>` is that it was fetched moments ago,
  and a task queued at 18:00 runs at 03:00. `worktree.create` takes `base`
  (live-probed 2026-09-02, same ref the CLI's `--base` takes) and is handed the
  COMMIT SHA, never `origin/<name>`: a ref name makes the new branch TRACK it,
  and under `push.default=upstream` an agent's `git push` would land on main. A failed fetch
  falls back to the last fetched ref (then to the local branch) and SAYS which
  in the log — offline must not stop the night. `origin/HEAD` unset and no
  `[worktree] base` = no base passed at all, i.e. exactly the old behaviour.
  `post_create` runs on the REOPEN path too (a retry gets the same checkout),
  so it has to be idempotent, and a non-zero exit requeues rather than starting
  an agent on a half-prepared checkout — a session that discovers the missing
  `.env` has already spent the tokens.
- **A task's pull request is polled, never pushed**: the session opens it at a
  moment collie never hears about, so `findPullRequest` (core/src/pr.ts) asks
  `gh pr list --head <branch> --state all` at `task complete` and, for
  running/blocked/review tasks with a branch and no PR yet, at most 3 tasks per
  tick and per task no more than every 10min (`prCheckedAt` is written whether
  or not one was found, so "no PR" costs one call per 10min, not one per tick).
  Every failure — no gh, no GitHub remote, not logged in, bad JSON — is null:
  this is decoration, and nothing about a night may hinge on a third-party CLI.
  `gh` is resolved absolutely (`COLLIE_GH_BIN` → /opt/homebrew/bin →
  /usr/local/bin → bare `gh`) for the same reason as `/usr/sbin/ioreg`: launchd's
  PATH has neither Homebrew prefix.
- Two task axes, do not conflate them: `size` = token-cost estimate (feeds the
  quota math + conservative cap), `priority` = queue order ONLY (no gating
  power). `model` is neither axis: free-form, passed verbatim as the task's
  agent's model flag (`--model`, codex `-m`; unset = the agent's own default),
  which is why nothing validates it against an enum. Its config default is
  per agent too. `defer` no longer exists — a task in collie is by definition
  unattended, night-eligible work. New task fields need a `?? default` in
  `parseTaskFile` — existing files on disk predate them.
- Same for config: `loadConfig` writes `DEFAULT_CONFIG_TOML` only when the file
  is MISSING (with `wx`, after `ensureDataDirs` — a fresh machine has no
  `~/.collie` yet), so a config written before a feature never grows its
  section. Every key must survive absence via `pick(..., DEFAULT_CONFIG.x)`,
  and the Config tab shows the EFFECTIVE value, not the file's text — "presence
  off" there with no `[presence]` block on disk is the defaults working.
- WIP counts `running` only — a task blocked on a question burns no tokens, so
  it must not starve the night. `dispatch.asking_limit` (min 1; 0 would pause
  dispatch forever) backstops the pile of unanswered questions instead.
- Question capture: the Notification hook stores `payload.message` in
  `run.question` (300-char cap); the dispatcher's `scrapeQuestions` writes the
  real pane text to `runs/<id>/question.txt` once per blocked episode
  (`questionScrapedAt` marks it). The stop hook clears both — an answered
  question must not linger. The task list's `a` answers via `agent.send` + explicit
  `pane.send_keys` Enter and leaves status alone (the stop hook unblocks).

- `done` ≠ merged, and the difference is the point. Merging a task's branch IS
  the review, so the dispatcher's `adoptMerged` promotes a `review` task whose
  branch HEAD already contains straight to `done` (`source: merge-detect`) —
  and what is left in `done` with an unmerged branch is therefore work the human
  looked at and dropped, which the list shows as `🗑 Dropped` (`x` discards,
  `u` reopens). Four constraints hold that up:
  1. The branch's BIRTH COMMIT is what makes "contained in HEAD" mean "landed":
     a branch that never got a commit is contained from birth, and
     auto-completing it would archive a task — an uncommitted plan, say — no
     human ever read. `run.baseCommit` records it at dispatch; tasks dispatched
     before that field existed fall back to `forkPoint`, the oldest reflog entry
     ("branch: Created from …"), which unlike `merge-base` still answers AFTER
     the branch was merged — which is exactly when it is asked. Neither
     available (reflog expired, `logAllRefUpdates` off) = "don't know" = left
     alone.
  2. Nothing is recorded on the task. Dropped-ness is re-derived from git every
     scan (`core/branches.ts`), so merging a dropped task's branch a week later
     un-drops it and discarding the branch ends it, with no field to go stale
     and no second truth to disagree with gc.
  3. The scan runs from the BRANCH side (unmerged `collie/*` whose id is not in
     the working set), never by walking the archive — that directory only
     grows. Its repo roster lives in `branches.json`, seeded from the working
     set and kept while any collie branch survives; only a cold start (no file
     yet) reads a bounded slice of the archive to find repos at all.
  4. The PULL REQUEST is the second witness, for what containment cannot see:
     a squash/rebase merge never puts the branch tip in main, and a GitHub
     merge is invisible until something fetches. `checkPullRequests` keeps
     re-asking a review task's PR (10min clock, shared 3/tick budget) and
     `pullRequestLanded` adopts it only when `state = MERGED` AND `baseRefName`
     is the default branch (`origin/HEAD`, else `gh repo view`; unknown = not
     landed). That one fact IS recorded — `run.prState` — because git cannot
     re-derive it, and `droppedTasks` reads it so a squash-merged task is not
     shown as 🗑 Dropped. Its git-side twin is `run.landedAt`, written when the
     scan adopts a contained branch: a later `pull --rebase` of main drops the
     merge commit and re-hashes the work, and the tip is out of main for good
     (seen live 2026-12-11). Only adoption records it — a branch rewritten
     BEFORE the scan saw it contained still reads as dropped.
  Adoption also RECLAIMS the pane (`pane.close`, which takes the workspace with
  it) and clears `run.paneId` in the same transition patch — the last chance to,
  since an archived task is out of `updateTask`'s reach. The worktree is left
  for gc: it is what makes a later `claude --resume` land on the files as the
  agent left them. What survives all of it is the session, so the list/detail
  `o` reopens a finished task's conversation in a fresh workspace — the
  transcript lives under `~/.claude` and outlives pane, worktree and branch, and
  `claude --resume <id>` resolves a session id from ANY cwd (live-probed:
  resuming elsewhere loads the conversation and appends to the original
  transcript). That is why teardown can be eager without losing the record.
  `done→review` is legal so `u` can work, and `transition` deletes the archived
  copy after writing the live one (a crash leaves a duplicate, never nothing).
  `discardTaskWork` is the one destructive path: worktree → prune → `branch -D`,
  refusing outright on tracked changes. That ORDER is not optional — git will
  not delete a branch a checkout still holds.
- `collie gc` reports a task ONLY while something collectable survives: the
  archive grows forever, so "branch already deleted by a human" has to drop out
  of the output (counted as `already clean`) rather than reappear every run.
  Three things make that hold — `localBranches` (one list per repo) answers
  "does the branch still exist" BEFORE any merge question; `commitsAhead`
  returns null, not `[]`, when it could not ask (a vanished branch used to read
  as "0 commits ahead", i.e. as unmerged work); and `worktree prune` runs per
  repo BEFORE branch deletion, because a checkout deleted with `rm` leaves an
  admin entry and `git branch -d` refuses a branch "used by" it — pruning
  afterwards would wedge that branch for good. `dirtyState` splits the two
  risks: tracked changes stop gc dead (`--force` included), untracked files
  only need `--force`, which deletes them outright.
- Requeueing MUST clear `run.paneId` (see `requeueOrFail`) — the dispatch
  candidate filter skips tasks with a paneId (half-spawn adoption guard) and a
  stale one starves the task forever. It must ALSO `pane.close` the pane when
  the failure happened after `agent.start`: agent names are server-unique and
  the task id is the name, so a surviving pane makes every retry die with
  `agent_name_taken` (the task then burns all attempts without ever running).
- `retryTask` (human-initiated) resets `attempts` to 0; a plain requeue does
  not. Retrying an exhausted task with no reset gives the dispatcher zero
  retries, so the first hiccup fails it again immediately.
- The dispatcher answers ONLY the startup dialogs its adapter table lists
  (folder trust for each agent, codex's update prompt → Skip). Anything else
  is left alone to time out (`spawn_timeout`, last screen saved to
  `runs/<id>/spawn-screen.txt`). For claude that includes the startup
  confirmation `bypassPermissions` adds, so such a task wedges until
  `ready_timeout_sec`. `permission_mode` (default `auto`) is claude-only.
- Dispatcher SIGTERM handling: interrupt the inter-tick sleep AND exit
  non-zero (launchd KeepAlive restarts only on unsuccessful exit).
- Hooks must always exit 0 and stay <200ms; failures are swallowed to
  `logs/hooks.log`.
- Limit hits: scrape the pane for "You've hit your … limit · resets …", trust
  Claude's own reset time → `quota.json.blockedUntil` (+jitter); requeue
  WITHOUT burning an attempt.
- Generated artifacts (plists, hook settings, prompt footers) use absolute
  bun + script paths — panes and launchd have no reliable PATH.
- TUI cursor discipline (`tui/src/cursor.ts`): the hardware cursor is parked
  at the focused input for IME preedit anchoring; DECSC before parking, and a
  stdout write-hook DECRC-restores before any non-ours write so Ink's
  relative repaints keep their origin. Ink renders in the alternate screen
  (`runTui`); text input accumulates chunks in a ref (IME commit bursts race
  React batching otherwise). Text-input rows are position-fixed — if you
  change a form's layout, update REPO_ROW/TITLE_ROW/INPUT_COL in newTask.tsx
  and ANSWER_INPUT_ROW/QUESTION_LINES in views/tasks.tsx (the answer overlay pads
  the question block to a fixed height so the input row cannot drift). The
  forecast header (2nd line) renders ONLY when no overlay is open — an extra
  line above a form would shift every fixed row.
- Screen words name what a thing IS or DOES, never which internal lever moved.
  Two that failed that test and were changed: the tab was "Harvest" (a ritual
  the user had to be told about, and wrong once the list held queued and
  running work — it is `views/tasks.tsx`, `TaskList`, `orderedTasks` now), and
  the header's mode chip read `● cons`, an abbreviation of gate vocabulary that
  says nothing at all. `modeLabel` (core/quota/forecast.ts) renders a mode as
  what it will pick up — `any size` / `up to M` (the `conservative_max_size`
  cap, read from config, never assumed) / `paused` — i.e. in the S/M/L the
  new-task form already made the human answer. config.toml and `dispatcher
  status` still name the modes; the Config tab is the ONE place both appear
  (`00:00-07:00 full — any size`), so the two vocabularies meet exactly once,
  where someone would go to ask.
- There are two tabs, Tasks and Config. Tasks is ONE list of every task, in
  the order a human deals with it: the three groups that want a decision
  (✅ Review / ❓ Asking / ❌ Failed, coloured) then the two that want nothing
  (🏃 Running / ⏳ Queued, colourless — that is the whole signal), then 🗑 Dropped
  and the folded 📦 Done. A Board tab of 5 kanban lanes used to hold the second
  half; three of its lanes repeated this list and the SAME KEY meant different
  things per tab (`J` jump vs priority-down, `x` discard-branch vs cancel),
  which is what the merge was for. Group-specific keys ride in the group HEADER
  (`⏳ Queued 3 · e edit · [ ] reorder · x delete`) — the pattern 🗑 Dropped
  already used; the footer stays the universal set. `x` now has one meaning,
  "throw this away", and the confirm dialog says what that costs for the status
  under the cursor. Queue order is `[`/`]` because `j`/`k` are list movement and
  `J` is the jump — and the cursor follows the card it moved, which is only
  correct because `reorderPlan` RENUMBERS the queue densely instead of trading
  two priorities: every task is created at the same default, and swapping equal
  numbers is not a swap — ±1 off a shared value jumps the card past the whole
  tied block (the board shipped that bug invisibly, since nothing followed the
  card). Only the entries whose number changes are written.
- Done work is still reachable: the list ends in a folded `📦 Done N · A to open`
  line that `A` expands into a 4th group (newest 20, `endedAt` desc, Enter opens
  the same Detail). It reads `listArchived(limit)`, NOT the snapshot —
  `snap.tasks` stays the working set the board and dispatcher reason about, and
  the archive only grows, so selection is by file mtime and `limit: 0` (folded)
  is a single readdir per tick. Archived tasks reach `orderedTasks` only through
  its second argument.
- Ink has NO scrolling: anything past the last row is gone, so every view
  budgets rows explicitly. The task list counts each rendered line (group header,
  title, each detail line, the `… +N more` row — that last one is what
  overflows if you forget it, and it is also what makes truncation honest) and
  slides its window down until the focused card is inside it. Below
  `NARROW_COLUMNS` (70) the tab bar drops the wordmark and the help hint; the
  list itself needs no narrow variant, which is what killing the five-lane
  board bought. `Detail` cuts every line to the pane width for the same reason
  — a wrapped line shifts the rest and the repaint lands on the previous frame,
  which reads as corruption.
- Whitespace is budgeted, not decorative: the task list and Config compute their rows
  with the blank separators included and drop them FIRST when the pane is short
  (the list's `airy` flag needs the whole list to fit; Config falls back
  spaced → packed → `… +N lines`). Never add a bare blank `<Text>` outside that
  arithmetic — Ink cannot scroll, so it costs a real line of content.
- `displayWidth` carries an explicit East_Asian_Width=W table for the symbol
  blocks (✅ ❌ ❓ are 2 cells, ✓ ✗ · are 1) and reads U+FE0F/U+FE0E, which is
  what decides "⚙" (1) vs "⚙️" (2). Guessing by block is wrong in both
  directions; `padToWidth` builds the Config label column on top of it.
- View text is truncated/wrapped by `truncateToWidth`/`wrapToWidth`, never by
  Ink's `wrap="truncate"`: Ink miscounts CJK by a cell and the line runs past
  the pane width. Any box that must line up with that arithmetic needs an
  explicit `width` (not flexGrow) so yoga cannot round differently.
- Jumping to a task's pane uses `agent.focus {target: paneId}` (0.8.0 also has
  `pane.focus`; tab/workspace focus need ids a task may not carry). Focusing is
  also what marks a tab seen, i.e. what turns herdr's `done` badge off.
- `collie new [--popup]` is the capture form alone, for a herdr `type = "popup"`
  keybinding (`prefix+t`): the popup inherits the calling pane's cwd, so
  `repoRootOf(cwd)` — the MAIN repo, via `--git-common-dir`, so standing in a
  collie worktree does not propose a worktree of a worktree — heads the repo
  candidates. It says everything twice (stdout for a terminal, `showNotification`
  for a popup that is about to vanish) and only closes the popup with `--popup`.
  Its one layout constraint: the form's inputs park the hardware cursor at
  `REPO_ROW`/`TITLE_ROW` counted from the top of the SCREEN, so the standalone
  view must keep exactly one header line above the form, like the TUI's tab bar
  (`newTask.test.tsx` asserts it).
- `collie done` closes the review loop from wherever the human is: explicit id
  → `COLLIE_TASK_ID` (typed as `!collie done` in the agent's own input box) →
  the task owning `HERDR_ACTIVE_PANE_ID`/`HERDR_PANE_ID`. Bound to a herdr key
  via `[[keys.command]]`, which runs `type = "shell"` commands DETACHED — no
  stdout reaches anyone, so every outcome also goes out as
  `notification.show` (sound ∈ none|done|request). That call is advisory: it
  answers `{shown, reason}` with reason ∈ shown|disabled|rate_limited|
  no_foreground_client|busy — `disabled` when the user has `[ui.toast]
  delivery = "off"`, `busy` while another toast still occupies the slot. Never
  treat a toast as delivered; `collie done` also renames the pane (`✓ <id>`),
  which persists and needs no user setting. `pane.rename` touches `label` only
  — `agent.list`'s `name` (the uniqueness key for agent.start) is separate.
  Because the toast is the ONLY channel, nothing in `runDoneCommand` may throw
  past it: arg parsing and id resolution (`listTasks` touches the filesystem)
  sit INSIDE the try, and `showNotification` falls back to
  `DEFAULT_CONFIG.herdr.socketPath` when `loadConfig` throws — reading the
  socket path out of the very config it needs to complain about is a circular
  dependency whose failure mode is total silence, which reads exactly like the
  keybinding being dead.
- Herdr plugins (`herdr-plugin.toml`, `plugin.link`) work on 0.7.1, but
  `[[link_handlers]]` do NOT fire on pane link clicks: clicking hands the URL
  to the OS (`link_click` exists in the binary but is unwired in this build),
  and Ghostty only makes http(s) clickable, under cmd+shift. Don't build on it.

## Testing conventions

- Store tests: fresh `COLLIE_HOME` per test (`freshHome()` pattern); the
  2-process hammer test guards the locking (final rev must equal total writes).
- Herdr client tests run against a fake unix socket (`Bun.listen`).
- Quota gate is a pure function; ccusage is faked via `COLLIE_CCUSAGE_BIN`.
- Live TUI/dispatcher verification: spawn a Herdr pane via the socket API
  (`workspace.create` → `pane.send_text` + Enter), drive with
  `pane.send_keys`, assert on `pane.read` text. Close the workspace after.
- E2E dispatch tests: sandbox git repo + temp COLLIE_HOME; expect the
  folder-trust dialog on first spawn in a new repo.

## Style

- TypeScript strict, `.ts`/`.tsx` extension imports, no default exports.
- Minimal deps (yaml, smol-toml, ink, react — that's the whole tree).
- JSX is the CLASSIC runtime (`"jsx": "react"`, so every .tsx imports React)
  and `tui`/`new` set `NODE_ENV=production` just before their lazy import.
  React's dev reconciler records a `performance.measure()` per render and never
  clears them — an open TUI grew past 6GiB. The automatic runtime would break
  that: Bun picks jsx vs jsxDEV at process START, and production React exports
  no jsxDEV, so going back to `react-jsx` crashes the TUI on its first render.
  **Every .tsx starts with `/** @jsxRuntime classic */`**, because Bun applies
  only the tsconfig of the directory it was STARTED in: run from anywhere
  else (a herdr popup inherits the calling pane's cwd), `"jsx": "react"` is
  invisible, the files compile to the automatic runtime, and that same crash
  hits `collie tui` / `collie new`. A tsconfig inside the package does not
  help (probed); the pragma does, and `tui/test/jsx-runtime.test.ts` enforces it.
- Comments state constraints the code can't show (wire quirks, race guards),
  not narration.
