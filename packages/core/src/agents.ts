import * as path from "node:path";
import * as YAML from "yaml";
import { detectLimitHit, parseResetPhrase } from "./quota/limits.ts";
import { runsDir } from "./paths.ts";
import type { AgentKind, Config, Task } from "./types.ts";

/**
 * Everything collie knows about one agent CLI, so dispatch, hooks, the
 * watchdog and the gates read a table instead of hardcoding claude.
 * Live-probed 2026-11-28: herdr 0.9.5, claude 2.1.332, codex 0.172.0,
 * agy 1.5.18, pi 1.7.0, hermes 0.23.3.
 */

/**
 * What the user's own ~/.hermes holds, resolved by the caller (the adapter
 * stays pure). Each path is null when it does not exist.
 */
export interface HermesUserState {
  envFile: string | null;
  authFile: string | null;
  /** ~/.hermes/plugins/herdr-agent-state — what makes herdr report hermes's agent_session */
  pluginDir: string | null;
  /** the `model:` value of ~/.hermes/config.yaml, verbatim; undefined when unreadable */
  model: unknown;
}

/** Resolved paths a launch needs. Pure inputs: the caller does the git calls. */
export interface LaunchInputs {
  task: Task;
  /** where the agent runs: the worktree, or the repo itself */
  cwd: string;
  collieHome: string;
  /** this collie checkout (installRoot()) */
  installRoot: string;
  /** absolute bun binary (process.execPath) */
  bunPath: string;
  /** absolute path of the cli's index.ts */
  cliEntry: string;
  /** runs/<id> */
  runDir: string;
  /** `git rev-parse --git-common-dir` of the repo, absolute; null when git could not say */
  repoGitCommonDir: string | null;
  /** `git rev-parse --git-dir` inside cwd, absolute (a worktree's own .git/worktrees/<wt>) */
  gitDir: string | null;
  config: Config;
  /**
   * collie's own identity vars (COLLIE_TASK_ID, and COLLIE_HOME when it is
   * overridden) — what every command the agent runs must still see.
   */
  collieEnv: Record<string, string>;
  /** only resolved (and only read) for hermes tasks */
  hermesUser?: HermesUserState;
}

export interface LaunchPlan {
  /** native flags for `agent.start {args}` */
  args: string[];
  /** extra pane env — a pane is born with its env, so this is known before the pane exists */
  env: Record<string, string>;
  /** files to write before agent.start (absolute path -> content; `mode` e.g. 0o755) */
  files: Array<{ path: string; content: string; mode?: number }>;
  /** symlinks to (re)create before agent.start: `path` -> `target`; parents are created */
  links?: Array<{ path: string; target: string }>;
}

/**
 * A startup dialog collie may answer. `options` lists EVERY option label in
 * the dialog, exactly as shown (cursor glyph and "N." numbering stripped), so
 * the cursor can be located among them; `target` is the one to choose.
 * `markers` must all be on screen besides the options — what tells this dialog
 * apart from any other screen that happens to contain a word like "Skip".
 */
export interface DialogRule {
  name: string;
  markers: string[];
  options: string[];
  target: string;
}

export interface AgentLimitHit {
  kind: string;
  /** the reset phrase as printed, when there was one */
  resetPhrase: string | null;
  resetAt: Date | null;
}

export interface AgentAdapter {
  kind: AgentKind;
  /** herdr `agent.start` kind */
  herdrKind: string;
  /** takes per-session hooks (session id, heartbeats, completion of a turn) */
  hooks: boolean;
  /**
   * A hook moves the task to `blocked` when the session waits for a human
   * (claude's Notification). Without one the dispatcher derives blocked from
   * herdr's pane status instead.
   */
  reportsBlocked: boolean;
  /** gated by Anthropic's limits / ccusage / quota.json blockedUntil */
  anthropicQuota: boolean;
  dialogs: DialogRule[];
  launch(inputs: LaunchInputs): LaunchPlan;
  /**
   * Pause between `interactive_ready` and the prompt. Some agents report ready
   * while their input is still being set up (hermes swallowed a prompt sent
   * 1.5s after ready). Default PROMPT_SETTLE_MS.
   */
  promptSettleMs?: number;
  /**
   * A file the agent appends every SUBMITTED message to (runDir = runs/<id>).
   * Growth containing the prompt is proof it was submitted, where the screen
   * can only suggest it: text echoed into a still-canonical tty looks exactly
   * like text in the input box (live, hermes). Unset = screen evidence only.
   */
  submitLog?(runDir: string): string;
  /** shell command that reopens a finished session from any cwd; runDir = runs/<id> */
  resumeCommand(sessionId: string, runDir: string): string;
  detectLimit(paneText: string, now?: Date): AgentLimitHit | null;
}

export const PROMPT_SETTLE_MS = 1500;

const CLAUDE_HOOK_EVENTS = ["SessionStart", "Stop", "Notification", "PostToolUse", "SessionEnd"] as const;

/** "PostToolUse" -> "post-tool-use": the collie hook name for an event. */
function hookName(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}

function cliCommand(i: LaunchInputs, ...args: string[]): string {
  return [i.bunPath, i.cliEntry, ...args].join(" ");
}

export function claudeSettingsPath(runDir: string): string {
  return path.join(runDir, "settings.json");
}

export function agySettingsPath(runDir: string): string {
  return path.join(runDir, "agy-settings.json");
}

// claude's folder-trust dialog: 2.1.332 opens it with the cursor on "No, exit",
// ABOVE "Yes, I trust this folder" — a bare Enter makes claude exit.
const CLAUDE_TRUST: DialogRule = {
  name: "claude folder-trust",
  markers: [],
  options: ["No, exit", "Yes, I trust this folder"],
  target: "Yes, I trust this folder",
};

const claude: AgentAdapter = {
  kind: "claude",
  herdrKind: "claude",
  hooks: true,
  reportsBlocked: true,
  anthropicQuota: true,
  dialogs: [CLAUDE_TRUST],
  launch(i) {
    const settingsFile = claudeSettingsPath(i.runDir);
    const settings = {
      permissions: {
        // The completion callback must never hit a permission prompt at 3am.
        allow: [`Bash(${cliCommand(i)} task:*)`],
        additionalDirectories: [i.runDir],
      },
      hooks: Object.fromEntries(
        CLAUDE_HOOK_EVENTS.map((event) => [
          event,
          [{ hooks: [{ type: "command", command: cliCommand(i, "hook", hookName(event)) }] }],
        ]),
      ),
    };
    return {
      // claudeArgs stays LAST so an explicit flag can still override what the
      // task's own fields asked for; an unset model passes no flag at all.
      args: [
        "--settings", settingsFile,
        "--permission-mode", i.task.permissionMode,
        ...(i.task.model ? ["--model", i.task.model] : []),
        ...i.task.claudeArgs,
      ],
      env: {},
      files: [{ path: settingsFile, content: JSON.stringify(settings, null, 2) }],
    };
  },
  resumeCommand: (id) => `claude --resume ${id}`,
  detectLimit(text, now) {
    const hit = detectLimitHit(text, now);
    return hit ? { kind: hit.kind, resetPhrase: hit.resetPhrase, resetAt: hit.resetAt } : null;
  },
};

/**
 * codex's hook events. SessionStart fires on the FIRST TURN, not at launch.
 * Deliberately few: herdr already supplies the heartbeat (PostToolUse's job)
 * and the blocked state (there is no Notification event, and PermissionRequest
 * is silent under `-a never`) through dispatcher/signals.ts, and every entry
 * costs launch-line bytes (see codex.launch).
 */
const CODEX_HOOK_EVENTS = ["SessionStart", "Stop", "SessionEnd"] as const;

/** Pane env var naming the per-task hook wrapper; codex's hook entries refer to it. */
export const HOOK_ENV = "COLLIE_HOOK";

export function hookWrapperPath(runDir: string): string {
  return path.join(runDir, "hook");
}

/**
 * collie hook name for an agent's hook event name: "PostToolUse" ->
 * "post-tool-use"; codex's PermissionRequest is its nearest thing to claude's
 * Notification. What `collie hook` with no name argument (the wrapper's call)
 * derives from the payload's `hook_event_name`.
 */
export function hookNameForEvent(event: string): string {
  return event === "PermissionRequest" ? "notification" : hookName(event);
}

/** Double-quoted /bin/sh word: only \ " $ ` are special inside. */
function shDouble(s: string): string {
  return `"${s.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;
}

/** The per-task wrapper every hook-taking agent but claude calls: `<wrapper> [<hook name>]`. */
function hookWrapperFile(i: LaunchInputs, opts: { dropPaneId?: boolean } = {}): LaunchPlan["files"][number] {
  return {
    path: hookWrapperPath(i.runDir),
    content: `#!/bin/sh\n${opts.dropPaneId ? "unset HERDR_PANE_ID\n" : ""}exec ${shDouble(i.bunPath)} ${shDouble(i.cliEntry)} hook "$@"\n`,
    mode: 0o755,
  };
}

const CODEX_LIMIT_RE = /You'?ve hit your usage limit/i;
const CODEX_RETRY_RE = /Try again at\s+([^\n]+?)\.?\s*$/im;

/**
 * Only one sample of codex's "Try again at <time>" exists, so the phrase is
 * tried as a clock time ("3:45 PM", "15:45") and then as a full date; anything
 * else is null and the caller falls back to a fixed backoff.
 */
export function parseCodexRetryAt(phrase: string, now = new Date()): Date | null {
  const p = phrase.trim().replace(/(\d)(st|nd|rd|th)\b/gi, "$1");
  const clock = parseResetPhrase(p, now);
  if (clock) return clock;
  const h24 = /^(\d{1,2}):(\d{2})$/.exec(p);
  if (h24 && Number(h24[1]) < 24 && Number(h24[2]) < 60) {
    const c = new Date(now);
    c.setHours(Number(h24[1]), Number(h24[2]), 0, 0);
    if (c <= now) c.setDate(c.getDate() + 1);
    return c;
  }
  const t = Date.parse(p);
  return Number.isFinite(t) && t > now.getTime() ? new Date(t) : null;
}

const codex: AgentAdapter = {
  kind: "codex",
  herdrKind: "codex",
  hooks: true,
  // codex has no Notification event and PermissionRequest is silent under
  // `-a never`: a codex that waits on a human only shows in herdr's status.
  reportsBlocked: false,
  anthropicQuota: false,
  dialogs: [
    {
      // Confirming persists per REPO into ~/.codex/config.toml (worktrees of a
      // trusted repo are covered); queueing a task for a repo IS that decision.
      name: "codex folder-trust",
      markers: ["Trust this folder?"],
      options: ["Trust and continue", "Back to Agent Command Center"],
      target: "Trust and continue",
    },
    {
      // Prevented by check_for_update_on_startup=false; this is the backstop,
      // and it must never land on "Update now" — an unattended self-update.
      name: "codex update",
      markers: ["Update available"],
      options: ["Update now", "Skip", "Skip until next version"],
      target: "Skip",
    },
  ],
  launch(i) {
    const s = i.config.agents.codex;
    const dirs = [i.collieHome, i.repoGitCommonDir, i.gitDir].filter(
      (d, idx, all): d is string => !!d && all.indexOf(d) === idx,
    );
    // herdr TYPES the launch command into the pane's shell, and until zsh's
    // line editor is up the tty is canonical with a 1024-byte line limit
    // (agent_start_input_failed). With long paths the --add-dirs alone cost
    // ~500 bytes, so no hook may carry an absolute bun + index.ts: every entry
    // names "$COLLIE_HOOK", a per-task wrapper passed in the pane env, and the
    // event rides in the payload's hook_event_name. That relies on codex
    // running hook commands through a shell (its binary wraps them in an `sh`
    // read/printf pipeline); were it not to, the hooks would fail and herdr's
    // signals would still carry the task. TOML value: JSON string escaping is
    // valid TOML basic-string escaping.
    const hook = `{hooks=[{type="command",command=${JSON.stringify(`"$${HOOK_ENV}"`)}}]}`;
    const wrapper = hookWrapperPath(i.runDir);
    return {
      args: [
        "-c", "check_for_update_on_startup=false",
        "--dangerously-bypass-hook-trust",
        "-a", "never",
        "-s", "workspace-write",
        "-c", "sandbox_workspace_write.network_access=true",
        // COLLIE_HOME for the prompt file and `task complete`; the git dirs
        // because a worktree's index.lock lives in .git/worktrees/<wt>, which
        // the sandbox does not count as part of the checkout.
        ...dirs.flatMap((d) => ["--add-dir", d]),
        // codex hands its commands only the env its shell_environment_policy
        // lets through, and `inherit = "core"` (a real user config) strips
        // COLLIE_HOME: `task complete` then reads the wrong store ("no such
        // task", live). Hooks run with the full pane env, which hid it. `set`
        // applies after every filter but an include-allowlist.
        ...Object.entries(i.collieEnv).flatMap(([k, v]) => ["-c", `shell_environment_policy.set.${k}=${JSON.stringify(v)}`]),
        "-c", `hooks={${CODEX_HOOK_EVENTS.map((e) => `${e}=[${hook}]`).join(",")}}`,
        ...(i.task.model ? ["-m", i.task.model] : []),
        ...s.args,
      ],
      env: { [HOOK_ENV]: wrapper },
      files: [hookWrapperFile(i)],
    };
  },
  resumeCommand: (id) => `codex resume ${id}`,
  detectLimit(text, now = new Date()) {
    if (!CODEX_LIMIT_RE.test(text)) return null;
    const m = CODEX_RETRY_RE.exec(text);
    const phrase = m ? m[1]!.trim() : null;
    return { kind: "usage", resetPhrase: phrase, resetAt: phrase ? parseCodexRetryAt(phrase, now) : null };
  },
};

// Strings from the agy binary, not seen on a live screen.
const AGY_UNTIL_RE = /model \S+ is out of quota until ([^\n]+)/i;
const AGY_LIMIT_RE = /Quota exhausted|RESOURCE_EXHAUSTED/i;
const AGY_TAIL_LINES = 6;

const agy: AgentAdapter = {
  kind: "agy",
  herdrKind: "agy",
  // agy takes no per-session hooks (only a checkout-local .agents/hooks.json,
  // which would be written into the user's repo): it runs hookless, and its
  // session id is read from herdr's agent_session instead.
  hooks: false,
  reportsBlocked: false,
  anthropicQuota: false,
  dialogs: [
    {
      // trustedWorkspaces in the settings file prevents it; backstop only.
      name: "agy folder-trust",
      markers: ["Do you trust the contents of this project?"],
      options: ["Yes, I trust this folder", "No, exit"],
      target: "Yes, I trust this folder",
    },
  ],
  launch(i) {
    const s = i.config.agents.agy;
    const settingsFile = agySettingsPath(i.runDir);
    // Unmounted paths are invisible in agy's sandbox (bun fails EPERM on
    // index.ts without read_file), and network is granted per host. Never
    // --add-dir: it makes agy run its commands in that dir instead of cwd.
    const settings = {
      trustedWorkspaces: [i.cwd],
      permissions: {
        allow: [
          `write_file(${i.collieHome})`,
          ...(i.repoGitCommonDir ? [`write_file(${i.repoGitCommonDir})`] : []),
          `read_file(${i.installRoot})`,
          `read_file(${i.bunPath})`,
          `command(${cliCommand(i, "task")})`,
          ...s.allowHosts.map((h) => `read_url(${h})`),
        ],
      },
    };
    return {
      args: [
        "--mode", "auto",
        "--settings", settingsFile,
        ...(i.task.model ? ["--model", i.task.model] : []),
        ...s.args,
      ],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
      files: [{ path: settingsFile, content: JSON.stringify(settings, null, 2) }],
    };
  },
  resumeCommand: (id) => `agy --conversation ${id}`,
  detectLimit(text) {
    const until = AGY_UNTIL_RE.exec(text);
    if (until) {
      const phrase = until[1]!.trim().replace(/[.)\]]+$/, "");
      const t = Date.parse(phrase);
      return { kind: "quota", resetPhrase: phrase, resetAt: Number.isFinite(t) ? new Date(t) : null };
    }
    // The bare strings are generic enough to appear in a task's own output (a
    // grep, a test log), and a hit requeues for free and closes the pane — so
    // they only count at the bottom of the screen, where agy's own error is.
    const tail = text.split("\n").filter((l) => l.trim()).slice(-AGY_TAIL_LINES).join("\n");
    return AGY_LIMIT_RE.test(tail) ? { kind: "quota", resetPhrase: null, resetAt: null } : null;
  },
};

export function piExtensionPath(runDir: string): string {
  return path.join(runDir, "collie-pi-ext.ts");
}

/**
 * pi's lifecycle events -> collie hook names. session_start fires at STARTUP
 * (before the prompt, unlike codex's), agent_settled is the final idle of a run
 * (agent_end is not: pi may still retry or compact), tool_execution_end covers
 * every finalized tool call. pi has no permission or notification event.
 */
const PI_EVENTS: Record<string, string> = {
  session_start: "session-start",
  agent_settled: "stop",
  tool_execution_end: "post-tool-use",
  session_shutdown: "session-end",
};

/**
 * pi takes hooks as an EXTENSION (a TS module loaded via jiti with `-e`), so
 * collie writes one per task. Each event spawns the hook wrapper with a
 * claude-shaped payload, fire-and-forget: a handler that throws or waits would
 * be inside pi's own event loop.
 */
export function piExtensionSource(wrapper: string): string {
  return `// Generated by collie for one task: reports pi's lifecycle to \`collie hook\`.
import { spawn } from "node:child_process";

const HOOK = ${JSON.stringify(wrapper)};
const EVENTS = ${JSON.stringify(PI_EVENTS)};

export default function (pi) {
  for (const [event, name] of Object.entries(EVENTS)) {
    pi.on(event, async (_event, ctx) => {
      try {
        const payload = JSON.stringify({
          session_id: ctx?.sessionManager?.getSessionId?.(),
          hook_event_name: event,
          cwd: ctx?.cwd,
        });
        const child = spawn(HOOK, [name], { stdio: ["pipe", "ignore", "ignore"], detached: true });
        child.on("error", () => {});
        child.stdin.on("error", () => {});
        child.stdin.end(payload);
        child.unref();
      } catch {}
    });
  }
}
`;
}

const pi: AgentAdapter = {
  kind: "pi",
  herdrKind: "pi",
  hooks: true,
  // no permission/notification event: a pi waiting on a human only shows in herdr
  reportsBlocked: false,
  anthropicQuota: false,
  dialogs: [
    {
      // --no-approve means project files are never trusted and this never shows;
      // backstop only, and only for this session — nothing persisted.
      name: "pi project-trust",
      markers: ["Trust project folder?"],
      options: ["Trust", "Trust parent folder", "Trust (this session only)", "Do not trust", "Do not trust (this session only)"],
      target: "Trust (this session only)",
    },
  ],
  launch(i) {
    const s = i.config.agents.pi;
    const ext = piExtensionPath(i.runDir);
    return {
      // pi has no approval system and no sandbox, so there is nothing to grant:
      // its commands run with the pane's env, unfiltered. --no-approve ignores
      // trust-gated project-local files (.pi/ extensions, settings) instead of
      // asking about them.
      args: ["--no-approve", "-e", ext, ...(i.task.model ? ["--model", i.task.model] : []), ...s.args],
      // PI_OFFLINE: no startup version check or model-catalog refresh
      env: { PI_OFFLINE: "1", [HOOK_ENV]: hookWrapperPath(i.runDir) },
      files: [hookWrapperFile(i), { path: ext, content: piExtensionSource(hookWrapperPath(i.runDir)) }],
    };
  },
  resumeCommand: (id) => `pi --session ${id}`,
  // pi prints its providers' errors verbatim; there is no fixed limit phrase to
  // match, so a limit hit goes the ordinary way (idle -> review).
  detectLimit: () => null,
};

export function hermesHomePath(runDir: string): string {
  return path.join(runDir, "hermes-home");
}

const HERDR_HERMES_PLUGIN = "herdr-agent-state";

const hermes: AgentAdapter = {
  kind: "hermes",
  herdrKind: "hermes",
  hooks: true,
  reportsBlocked: false,
  anthropicQuota: false,
  // reports interactive_ready while its banner/skills list is still rendering,
  // and a prompt sent then was shown and wiped (live); promptTaken's
  // persistence check is the backstop
  promptSettleMs: 8000,
  // the CLI's prompt_toolkit FileHistory, appended on submit
  submitLog: (runDir) => path.join(hermesHomePath(runDir), ".hermes_history"),
  dialogs: [
    {
      // telemetry.shared_metrics in the generated config prevents it; backstop.
      name: "hermes telemetry",
      markers: ["Help improve Hermes?"],
      options: ["Share with Nous", "No thanks"],
      target: "No thanks",
    },
  ],
  launch(i) {
    const s = i.config.agents.hermes;
    const home = hermesHomePath(i.runDir);
    const wrapper = hookWrapperPath(i.runDir);
    const u = i.hermesUser ?? { envFile: null, authFile: null, pluginDir: null, model: undefined };
    // Hook commands carry their collie name explicitly rather than trusting
    // the payload's hook_event_name spelling. on_session_end is NOT wired: its
    // payload carries turn_id / turn_exit_reason and it fired with the turn's
    // post_llm_call (live) — as session-end it would requeue a live task.
    // The probed shape is `<path> <name>`, unquoted; quoting only when the
    // path needs it, since how hermes splits the command is unprobed.
    const exe = /^[A-Za-z0-9_\-./]+$/.test(wrapper) ? wrapper : shDouble(wrapper);
    const hook = (name: string) => [{ command: `${exe} ${name}` }];
    const config = {
      // The user's own model block (provider, base_url, ...) — `-m` only names
      // a model, it cannot say where it is served from.
      ...(u.model !== undefined ? { model: u.model } : {}),
      hooks_auto_accept: true,
      hooks: {
        on_session_start: hook("session-start"),
        post_llm_call: hook("stop"),
        post_tool_call: hook("post-tool-use"),
      },
      // the first-run "Help improve Hermes?" prompt blocks the session
      telemetry: { shared_metrics: { enabled: false, send: false, offer_version: 2 } },
      ...(u.pluginDir ? { plugins: { enabled: [HERDR_HERMES_PLUGIN] } } : {}),
      // tools run in the gateway daemon, which hands commands only these
      terminal: { client_env_passthrough: ["COLLIE_HOME", "COLLIE_TASK_ID", "HERDR_PANE_ID"] },
    };
    return {
      args: ["--accept-hooks", ...(i.task.model ? ["-m", i.task.model] : []), ...s.args],
      env: {
        // One HERMES_HOME per task: hermes runs tools and hooks in a gateway
        // daemon per home, and the daemon keeps the env of whichever launch
        // started it — a shared home handed this task's commands another
        // pane's COLLIE_HOME / HERDR_PANE_ID (live).
        HERMES_HOME: home,
        // herdr launches through the login shell, where `hermes` may be the
        // user's function that sets this; never rely on it
        HERDR_AGENT: "hermes",
        [HOOK_ENV]: wrapper,
      },
      files: [
        // A retry reuses this home and so possibly the first attempt's gateway
        // daemon, whose env still names the DEAD pane: the session-start hook
        // would write it into run.paneId and reconcile would requeue the task
        // as pane_exited. The dispatcher records the pane itself, so hermes's
        // hooks simply never report one.
        hookWrapperFile(i, { dropPaneId: true }),
        { path: path.join(home, "config.yaml"), content: YAML.stringify(config, { lineWidth: 0 }) },
      ],
      links: [
        ...(u.envFile ? [{ path: path.join(home, ".env"), target: u.envFile }] : []),
        ...(u.authFile ? [{ path: path.join(home, "auth.json"), target: u.authFile }] : []),
        ...(u.pluginDir ? [{ path: path.join(home, "plugins", HERDR_HERMES_PLUGIN), target: u.pluginDir }] : []),
      ],
    };
  },
  // the session lives in the task's own HERMES_HOME, so the resume needs it too
  resumeCommand: (id, runDir) => `HERMES_HOME=${shDouble(hermesHomePath(runDir))} hermes --resume ${id}`,
  detectLimit: () => null,
};

export const AGENTS: Record<AgentKind, AgentAdapter> = { claude, codex, agy, pi, hermes };

/** Unknown kinds (a hand-edited task file) fall back to claude, like a missing field. */
export function adapterFor(kind: AgentKind | undefined): AgentAdapter {
  return (kind && AGENTS[kind]) || claude;
}

/** Shell command that reopens a task's session, or null when none was recorded. */
export function resumeCommand(task: Pick<Task, "id" | "agent" | "run">): string | null {
  const id = task.run?.sessionId;
  return id ? adapterFor(task.agent).resumeCommand(id, runsDir(task.id)) : null;
}

// --- startup dialogs ---------------------------------------------------------

const CURSOR_GLYPHS = ["❯", "›", "→", ">"];
/** a radio mark after the cursor (hermes: `→ (●) No thanks`, `  (○) Share with Nous`) */
const RADIO_RE = /^\([○●◯◉ ]\)\s*/;
/** box-drawing borders some dialogs are framed in */
const BORDER_RE = /^[\s│┃|]+|[\s│┃|]+$/g;

interface OptionLine {
  label: string;
  cursor: boolean;
}

function parseOptionLine(line: string): OptionLine {
  let s = line.replace(BORDER_RE, "");
  let cursor = false;
  const glyph = CURSOR_GLYPHS.find((g) => s.startsWith(g));
  if (glyph) {
    cursor = true;
    s = s.slice(glyph.length).trimStart();
  }
  s = s.replace(RADIO_RE, "").replace(/^\d+\.\s+/, "").trim();
  return { label: s, cursor };
}

/**
 * Lines holding `option`. An exact label wins; only without one does a
 * parenthetical suffix count ("Update now (recommended)" is "Update now",
 * "Trust parent folder (/path)" is "Trust parent folder") — so pi's "Trust"
 * is not also "Trust (this session only)", and "Skip until…" is never "Skip".
 */
function linesFor(lines: OptionLine[], option: string): number[] {
  const exact = lines.flatMap((l, idx) => (l.label === option ? [idx] : []));
  if (exact.length > 0) return exact;
  return lines.flatMap((l, idx) => (l.label.startsWith(`${option} (`) ? [idx] : []));
}

/**
 * The keys that move a startup dialog's cursor onto its rule's target and
 * confirm it, or null when no rule recognises the screen. Cursor-aware: the
 * default option differs between agents and versions (claude 2.1.332 defaults
 * to "No, exit"), so a bare Enter is never assumed. A dialog is only answered
 * when its markers are on screen, every one of its options appears on exactly
 * one line, and exactly one of those lines holds the cursor glyph — anything
 * less is a screen collie does not understand, and pressing Enter on it is how
 * an unattended agent ends up exiting or self-updating.
 */
export function resolveDialog(
  screen: string,
  rules: DialogRule[],
): { rule: DialogRule; keys: string[] } | null {
  const lines = screen.split("\n").map(parseOptionLine);
  for (const rule of rules) {
    if (!rule.markers.every((m) => screen.includes(m))) continue;
    // option -> the one line index it sits on
    const at = new Map<string, number>();
    let ok = true;
    for (const option of rule.options) {
      const hits = linesFor(lines, option);
      if (hits.length !== 1) {
        ok = false;
        break;
      }
      at.set(option, hits[0]!);
    }
    if (!ok || !at.has(rule.target)) continue;
    const order = [...at.entries()].sort((a, b) => a[1] - b[1]).map(([option]) => option);
    const cursorOn = order.filter((option) => lines[at.get(option)!]!.cursor);
    if (cursorOn.length !== 1) continue;
    const delta = order.indexOf(rule.target) - order.indexOf(cursorOn[0]!);
    const move = Array.from({ length: Math.abs(delta) }, () => (delta > 0 ? "Down" : "Up"));
    return { rule, keys: [...move, "Enter"] };
  }
  return null;
}
