# Changelog

All notable changes to collie. Format: [Keep a Changelog](https://keepachangelog.com/),
versions follow [SemVer](https://semver.org/). `collie update` prints the
sections between your old and new version, so keep the `## [X.Y.Z] - date`
heading shape.

## [Unreleased]

### Fixed
- A task whose branch you merged could show up under 🗑 Dropped once main was
  rebased afterwards (`git pull --rebase` drops the merge commit and re-creates
  the work under new commit ids, so the branch no longer looks merged). collie
  now remembers that it saw the merge when it marked the task done. Tasks
  finished before this release are not covered: if one appears under Dropped
  although its work is on main, `x` discards the leftover branch and loses
  nothing.
- `x` on a failed task did nothing while the TUI said "cancelled", so a failed
  task could only be retried, never cleared. It now moves the task to the
  archive, as does `collie task cancel`. The branch and worktree are kept: a
  branch with unmerged commits shows up under 🗑 Dropped, and `collie gc` still
  covers the rest.

## [0.6.2] - 2026-12-07

### Fixed
- A retried task could stay queued forever, start-now included. If an
  attempt's session had already recorded its pane before the attempt failed,
  the retry kept that dead pane on the task, and the dispatcher skips queued
  tasks that still hold a pane. Retrying (`r` in the TUI, `collie task retry`)
  now forgets the pane, and first closes it if it is still open — otherwise the
  re-run would collide with the old session's agent name.

## [0.6.1] - 2026-11-28

### Fixed
- 0.5.0 and 0.6.0 were cut without the two fixes released as 0.4.1 (`collie
  gc` / `d` finding a checkout whose task no longer records it, and `e` editing
  a queued task's prompt alone). 0.6.1 is 0.6.0 with 0.4.1 merged in. Coming
  from 0.4.1, update straight to 0.6.1 — `collie update` does this, since it
  always picks the newest tag — and read the 0.5.0 and 0.6.0 notes below.

## [0.6.0] - 2026-11-28

### Fixed
- `collie tui` and `collie new` crashed on their first render with
  `jsxDEV … is not a function` when started outside the collie checkout —
  which includes the herdr popup keybinding (`collie new --popup`), since a
  popup inherits the cwd of the pane it was opened from. Bun only reads the
  tsconfig of the directory it starts in, so the TUI's JSX setting was lost;
  every TUI source file now declares it itself.

## [0.5.0] - 2026-11-28

### Added
- A task can run on OpenAI's Codex CLI or Google's Antigravity CLI instead of
  Claude Code: `collie task add --agent codex|agy`, or `[defaults] agent` for
  every new task (default `claude`; existing tasks stay claude). `--model`
  goes to whichever agent runs the task. collie launches each agent so that
  nothing waits for a human: codex without approval prompts in its
  workspace-write sandbox (network on, update check off, hooks wired back into
  collie), agy under `--mode auto` with a per-task settings file that trusts
  the checkout and allows only the hosts you list. agy takes no per-session
  hooks, so collie follows it through herdr instead: pane status for activity
  and for waiting on a human, and herdr's record for the session id.
- Two more agents: Pi (`--agent pi`) and Hermes Agent (`--agent hermes`).
  **Neither has a sandbox.** Pi has no approval system and runs commands with
  your environment as it decides. Hermes asks only about patterns it considers
  dangerous.
  - collie launches Pi with `--no-approve`, so project-local `.pi/` files are
    ignored rather than asked about. A per-task extension reports Pi's session
    id and progress back to collie.
  - Each Hermes task gets its own `HERMES_HOME` in `~/.collie/runs/<id>/`. It
    links your `~/.hermes/.env`, `auth.json` and the herdr plugin, and uses the
    model from your `~/.hermes/config.yaml`. In testing, Hermes left a backup
    copy of `.env` in that folder, so assume the runs folder can hold a copy of
    your Hermes secrets.
  - `o` reopens a Hermes session inside that home.
  - Neither agent prints a fixed usage-limit message. If one runs out, the
    task goes idle and lands in review the ordinary way.
- After an agent reports ready, collie checks the screen once more and
  answers any startup dialog that is still open. Pi and Hermes report ready
  while their dialog is still showing. collie also checks that the prompt
  landed: the agent must start working, or the prompt text must appear on
  screen and still be there a few seconds later. If neither happens, collie
  sends the prompt once more, and never a third time. If the text is still
  sitting unsent in the agent's input box, collie presses Enter once instead
  of typing it again. Hermes had swallowed the
  first prompt even though herdr reported it as sent; once it even showed the
  text and then cleared it. Hermes now also waits 8 seconds after reporting
  ready before collie prompts it.
- Quota is per provider now. Anthropic's usage limits and a scraped claude
  limit hit hold claude tasks only, so a night that runs out of claude quota
  still dispatches codex and agy tasks. A codex or agy limit hit pauses only
  that agent's tasks, until the time the agent printed or for 60 minutes when
  it printed none. The task goes back to the queue without using up an attempt.
- **New config section — `collie update` and `collie doctor` name it, but
  existing config.toml files do not grow it:** `[agents.codex]` and
  `[agents.agy]`, `[agents.pi]` and `[agents.hermes]` (`model`,
  `model_choices`, `args`; agy also `allow_hosts`), plus two new keys under
  `[defaults]`: `agent`, and `agent_choices`, which sets the agents the
  new-task form offers and their order (default: all five). All of them have defaults, so
  you only need to add them to change something.
  `[defaults] model` / `model_choices` / `permission_mode` now apply only to
  claude tasks.
- In the TUI and `collie new`, the new-task form has an `agent:` step after
  size (preset to `[defaults] agent`), and the model step then offers that
  agent's own `model_choices`. Only the agents in `[defaults] agent_choices`
  are offered; if `[defaults] agent` is not among them, the form starts on the
  first one, and the Config tab notes it. The last step is one line taller, but the repo
  step with its candidate list is still the tallest, so a popup that fit the
  form before still does. The task list shows a
  non-claude task as `M codex@gpt-5.5` / `M agy`, Detail has an `agent` row
  (the permission row now appears only for claude tasks), and the Config tab
  has an `🤖 agents` section.
- `o` reopens a finished task's session with that agent's own resume command
  (`claude --resume`, `codex resume`, `agy --conversation`, `pi --session`,
  `hermes --resume`).
- `collie doctor` reports whether `codex`, `agy`, `pi` and `hermes` are
  installed (a `hermes` that is a shell function wrapping the binary is
  resolved to the binary), with their
  versions, looking them up the way the task's login shell would. A missing
  one is only a note, unless a queued or running task uses it; then it is a
  warning.

### Fixed
- An agent launch that herdr refuses with `agent_start_input_failed` is now
  retried until the start deadline. herdr types the launch command into a
  shell, and until the shell is ready it refuses lines over 1024 bytes. Before
  this, the refusal used up the task's attempts. codex's launch line is also
  much shorter now, so it no longer comes near that limit.
- After a limit hit (claude included), collie now closes the task's pane as
  it puts the task back in the queue. The agent left in that pane kept the
  task's name, so the retry failed with `agent_name_taken` and used up an
  attempt.
- Claude Code 2.1.332 opens its folder-trust dialog with the cursor on
  "No, exit", so collie's automatic Enter made claude quit ("Claude Code didn't
  start because this folder isn't trusted"). The task then failed to start in
  every new repo or worktree. collie now reads where the cursor is and moves it
  to "Yes, I trust this folder" before pressing Enter. A startup dialog collie
  does not recognise is left alone rather than answered blind; the last screen
  is saved to `runs/<id>/spawn-screen.txt` when a start times out.

## [0.4.1] - 2026-11-20

### Fixed
- A finished task whose file no longer records its worktree can be cleaned up
  again. `collie gc` went by `run.worktreePath` alone, so it skipped the
  checkout and then could not delete the branch that checkout still held;
  `d` and `collie done --close` answered "nothing to close". Both now fall back
  to asking git which checkout holds the task's branch, and the teardown asks
  herdr which workspace is open on it. Only a checkout sitting where dispatch
  puts one (`<worktree_root>/<repo>/<task id>`) is taken this way, so a
  worktree of your own on a task's branch is never collected.
- Editing a queued task's prompt with `e` in the TUI no longer opens the task
  file itself. The editor used to hold the whole file, frontmatter included, so
  a task the dispatcher started while the editor was open was saved back as
  queued with its pane and worktree record gone: every re-dispatch then failed
  with `agent_name_taken`, and neither `d` nor `collie gc` could find the
  worktree to remove. The editor now gets the prompt alone, and it is saved
  only if the task is still queued. `e` in the Detail view follows the same
  queued-only rule as the task list.

### Changed
- As a consequence, `e` no longer reaches a task's frontmatter. Hand-editing
  title, size, model and the like through it was never a supported path (task
  files are the store's to write), but it did work for a queued task.

## [0.4.0] - 2026-11-14

### Added
- A review task whose pull request is merged into the repository's default
  branch now moves to done on its own, the same way a branch merged into HEAD
  already did. This covers squash and rebase merges (where the branch never
  becomes part of main) and merges on GitHub that no local fetch has brought in
  yet. The dispatcher re-checks a review task's PR with `gh` at most every 10
  minutes. A PR merged into any other branch does not count, and running or
  blocked tasks are left alone until they reach review. Tasks closed this way
  are no longer listed as 🗑 Dropped.

## [0.3.0] - 2026-11-12

### Added
- `skills/collie`: a Claude Code skill covering the agent-facing CLI — when work
  suits an unattended run, how to write its prompt, and how to register and
  check tasks. Link it into `~/.claude/skills` (see the README).
- A new task can start right away instead of waiting for the schedule window:
  the capture form (TUI `n` and `collie new`) ends with a `start:` step
  (`in window` by default, or `now`), and `collie task add` takes `--now`. It is
  the same start-now the task list's `s` already offered, so it skips the
  schedule, presence, WIP and quota gates but still waits out a real limit hit.

### Changed
- herdr workspaces, tabs and panes that collie creates are now labelled with
  the task's title instead of its id (`t-20261109-a3f2`), so the sidebar says
  which task each one is. Titles are capped at 40 characters. The agent name is
  still the id, because herdr only allows `[a-z0-9_-]` there. Panes that are
  already running keep their old labels.

### Fixed
- `collie --help` now lists `task add --model`.
- `[done] close = true` now applies to `d` in the TUI too, not only to
  `collie done`: finishing a task from the TUI removes its worktree (or closes
  its pane) instead of leaving herdr workspaces to pile up. (#1)
- A task whose PR was merged on GitHub no longer shows as 🗑 Dropped just
  because the local checkout has not been pulled. Merged now means contained in
  HEAD *or* in origin's default branch (`origin/HEAD`, as last fetched), the same
  ref dispatch forks from — so a local main lagging behind it made every task
  branch look unmerged from birth. The same check lets a `review` task whose
  branch landed upstream move to done on its own.
- A branch with no commits of its own (e.g. the agent shipped through a branch
  of another name) is no longer reported as dropped.

## [0.2.0] - 2026-10-24

### Added
- `collie update [--check] [--now]`: fast-forwards the collie checkout to the
  newest `vX.Y.Z` release tag on origin, runs `bun install` when `bun.lock`
  changed, restarts the launchd dispatcher, and prints these notes. Refuses on
  uncommitted changes, a non-default branch, or running tasks (`--now`
  overrides the last).
- Release notices: once a day the dispatcher asks origin for release tags
  (`git ls-remote`, read-only) and the TUI header shows
  `↑ vX.Y.Z · collie update` when a newer one exists. Quiet on a development
  checkout (feature branch or uncommitted changes).
- Code-drift detection: `dispatcher.json` records the commit the dispatcher
  booted on. The launchd dispatcher restarts itself onto new code once the
  checkout's HEAD has moved and held still for a tick; a manual run only logs
  it. The TUI header flags a dispatcher or TUI running old code, and
  `collie dispatcher status` / `collie doctor` show it.
- `collie doctor` reports the collie version, update availability, dispatcher
  drift, and config sections your `config.toml` predates.

### New config section
- `[update]` — `check = true` (default on). Your existing `config.toml` does
  not get it automatically; defaults apply until you add it. Set
  `check = false` to stop the daily `git ls-remote`.
