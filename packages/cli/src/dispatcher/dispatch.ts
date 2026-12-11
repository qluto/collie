import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  HerdrError, PROMPT_SETTLE_MS, adapterFor, announceStart, getTask, gitDirOf, headCommit, hubHome, installRoot,
  readHermesUserState, reportTaskMetadata, resolveDialog, taskLabel, resolveWorktreeBase, runPostCreate, runsDir,
  taskWorktreePath, transition, updateTask, worktreeSettingsFor,
} from "@collie/core";
import type { Config, DialogRule, LaunchPlan, Task } from "@collie/core";
import { log, trackPane, untrackPane, type DispatcherCtx } from "./ctx.ts";
import { cliEntry, pointerPrompt, writeRunArtifacts } from "./artifacts.ts";

/**
 * agent.start refusals that mean "this shell is not ready YET". agent_pane_busy:
 * the login shell has not reached its prompt. agent_start_input_failed: herdr
 * types the launch command into the shell, and until zsh's line editor is up
 * the tty is canonical with a 1024-byte line limit — a long line is refused
 * outright (live, codex 2026-11-28). Both clear once the shell settles.
 */
export const START_RETRYABLE = new Set(["agent_pane_busy", "agent_start_input_failed"]);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Where the agent will live. Herdr 0.8.0's `agent.start` CREATES NO LAYOUT —
 * it adopts a shell pane already sitting at its prompt — and carries neither
 * cwd nor env, so the pane must be born with both.
 *
 * `readyPaneId` is a pane we made WITH the task's cwd+env: use it as is.
 * `ownedRootPaneId` is the bare shell a workspace we created came with, which
 * has the cwd but not the env — ours to close once the task's own pane exists.
 * A workspace we merely found (a human's, or a reopened worktree) contributes
 * neither: nothing in it is ours to reuse or to close.
 */
interface SpawnTarget {
  workspaceId?: string;
  readyPaneId?: string;
  ownedRootPaneId?: string;
  tabId?: string;
}

/** Find a workspace to spawn into: an existing agent pane with the same cwd wins. */
async function resolveWorkspace(
  ctx: DispatcherCtx,
  cwd: string,
  env: Record<string, string>,
): Promise<SpawnTarget> {
  const existing = ctx.agents.find((a) => a.cwd === cwd || a.foreground_cwd === cwd);
  if (existing) return { workspaceId: existing.workspace_id }; // someone else's pane: leave it alone
  try {
    const res = await ctx.herdr.request<Record<string, unknown>>("workspace.create", {
      cwd,
      label: cwd.split("/").at(-1),
      env,
      focus: false,
    });
    // tolerate shape drift: workspace id may sit at several places
    const ws = res.workspace as Record<string, unknown> | undefined;
    return {
      workspaceId: (res.workspace_id ?? ws?.workspace_id ?? ws?.id ?? res.id) as string | undefined,
      // born with our cwd AND our env: this is the task's pane
      readyPaneId: rootPaneOf(res),
      tabId: tabOf(res),
    };
  } catch (err) {
    log(ctx, `workspace.create failed for ${cwd}: ${(err as Error).message}; spawning without workspace`);
    return {};
  }
}

function rootPaneOf(res: Record<string, unknown>): string | undefined {
  const pane = res.root_pane as Record<string, unknown> | undefined;
  return pane?.pane_id as string | undefined;
}

function tabOf(res: Record<string, unknown>): string | undefined {
  const tab = res.tab as Record<string, unknown> | undefined;
  return tab?.tab_id as string | undefined;
}

/**
 * The pane the agent gets adopted into. `tab.create` is the only way to add one
 * to a workspace we did not create without touching a pane that may be a
 * human's — and unlike `worktree.create` it takes both cwd and env.
 */
async function createTaskPane(
  ctx: DispatcherCtx,
  task: Task,
  cwd: string,
  env: Record<string, string>,
  target: SpawnTarget,
): Promise<{ paneId: string; tabId?: string }> {
  if (target.readyPaneId) return { paneId: target.readyPaneId, tabId: target.tabId };
  const res = await ctx.herdr.request<Record<string, unknown>>("tab.create", {
    ...(target.workspaceId ? { workspace_id: target.workspaceId } : {}),
    cwd,
    env,
    label: taskLabel(task),
    focus: false,
  });
  const paneId = rootPaneOf(res);
  if (!paneId) throw new Error(`tab.create returned no root pane: ${JSON.stringify(res).slice(0, 120)}`);
  return { paneId, tabId: tabOf(res) };
}

/**
 * Free the agent name before requeueing. `agent.start` names are server-unique
 * and the task id doubles as the name, so a pane left behind by a failed
 * dispatch makes EVERY retry die with agent_name_taken — the task then burns
 * all its attempts without ever running. These panes never received a prompt,
 * so there is nothing to inspect (unlike a cancelled task's live pane).
 */
async function closeHalfSpawnedPane(ctx: DispatcherCtx, taskId: string, paneId: string): Promise<void> {
  try {
    await ctx.herdr.request("pane.close", { pane_id: paneId });
    log(ctx, `task ${taskId}: closed half-spawned pane ${paneId}`);
  } catch (err) {
    log(ctx, `task ${taskId}: pane.close ${paneId} failed: ${(err as Error).message}`);
  }
}

/** Bump attempts, then requeue (attempts remaining) or fail the task. */
export function requeueOrFail(ctx: DispatcherCtx, taskId: string, reason: string): void {
  const fresh = getTask(taskId);
  if (!fresh) return;
  untrackPane(ctx, taskId);
  if (fresh.status !== "queued" && fresh.status !== "running" && fresh.status !== "blocked") return;
  const attempts = fresh.attempts + 1;
  updateTask(taskId, (t) => {
    t.attempts = attempts;
  });
  if (attempts >= fresh.maxAttempts) {
    transition(taskId, "failed", { failureReason: reason }, { source: "dispatcher" });
    log(ctx, `task ${taskId}: ${reason} -> failed (attempts exhausted ${attempts}/${fresh.maxAttempts})`);
  } else {
    if (fresh.status !== "queued") {
      // clear pane identity: a requeued task must be dispatchable again
      transition(taskId, "queued", { failureReason: reason, paneId: undefined, tabId: undefined, sessionId: undefined }, { source: "dispatcher" });
    } else if (fresh.run?.paneId) {
      updateTask(taskId, (t) => {
        if (t.run) {
          delete t.run.paneId;
          delete t.run.tabId;
          delete t.run.sessionId;
        }
      });
    }
    log(ctx, `task ${taskId}: ${reason} -> queued (attempt ${attempts}/${fresh.maxAttempts})`);
  }
}

interface WorktreeResult {
  path: string;
  branch: string;
  workspaceId: string;
  rootPaneId?: string;
}

/**
 * Create (or reopen after a retry) the task's git worktree via Herdr so it
 * shows up as a first-class workspace in the sidebar. worktree.create
 * response includes the new workspace + root pane (verified 0.7.1).
 */
async function ensureWorktree(ctx: DispatcherCtx, task: Task): Promise<WorktreeResult | { error: string }> {
  const wtPath = taskWorktreePath(ctx.config.defaults.worktreeRoot, task);
  const branch = task.branch ?? `collie/${task.id}`;
  // Resolved HERE, not at task creation: the whole value of the base is that it
  // was fetched moments ago. A task queued at 18:00 and dispatched at 03:00
  // would otherwise fork from what origin looked like before dinner.
  const wt = worktreeSettingsFor(ctx.config, task.repo);
  const base = await resolveWorktreeBase(task.repo, wt);
  log(ctx, base
    ? `task ${task.id}: forking ${branch} from ${base.note}`
    : `task ${task.id}: origin/HEAD unset and no [worktree] base — forking from HEAD`);
  type WtResponse = {
    workspace?: { workspace_id?: string };
    worktree?: { path?: string };
    root_pane?: { pane_id?: string };
  };
  try {
    const res = await ctx.herdr.request<WtResponse>("worktree.create", {
      cwd: task.repo, branch, path: wtPath, label: taskLabel(task), focus: false,
      // create only: worktree.open reopens a checkout that already forked.
      ...(base ? { base: base.ref } : {}),
    });
    if (res.workspace?.workspace_id) {
      return {
        path: res.worktree?.path ?? wtPath,
        branch,
        workspaceId: res.workspace.workspace_id,
        rootPaneId: res.root_pane?.pane_id,
      };
    }
    return { error: `worktree.create returned no workspace: ${JSON.stringify(res).slice(0, 120)}` };
  } catch (createErr) {
    // Branch/path may exist from a previous attempt — reopen it.
    try {
      const res = await ctx.herdr.request<WtResponse>("worktree.open", {
        cwd: task.repo, path: wtPath, label: taskLabel(task), focus: false,
      });
      // No rootPaneId here on purpose: reopening can hand back a workspace that
      // was already open, whose root pane may be one a human is using. Only a
      // pane we just created is ours to close.
      if (res.workspace?.workspace_id) return { path: wtPath, branch, workspaceId: res.workspace.workspace_id };
    } catch {
      // fall through to the workspace scan below
    }
    // Already open as a workspace? Find the pane whose cwd is the worktree.
    const existing = ctx.agents.find((a) => a.cwd === wtPath);
    if (existing) return { path: wtPath, branch, workspaceId: existing.workspace_id };
    return { error: `worktree: ${(createErr as Error).message}` };
  }
}

/**
 * How the task's agent is launched in `cwd`. The adapter is pure; the paths it
 * needs — the git dirs above all, which only exist once the worktree does —
 * are resolved here, which is why this runs after the worktree and before the
 * pane: a pane is born with its env, and agy's comes from the plan.
 */
/** The vars that identify a task to everything its session runs. */
export function collieEnvFor(task: Task): Record<string, string> {
  return {
    COLLIE_TASK_ID: task.id,
    ...(process.env.COLLIE_HOME ? { COLLIE_HOME: process.env.COLLIE_HOME } : {}),
  };
}

export function launchFor(task: Task, cwd: string, config: Config): LaunchPlan {
  return adapterFor(task.agent).launch({
    task,
    cwd,
    collieHome: hubHome(),
    installRoot: installRoot(),
    bunPath: process.execPath,
    cliEntry: cliEntry(),
    runDir: runsDir(task.id),
    repoGitCommonDir: gitDirOf(task.repo, "--git-common-dir"),
    gitDir: gitDirOf(cwd, "--git-dir"),
    config,
    collieEnv: collieEnvFor(task),
    ...(task.agent === "hermes" ? { hermesUser: readHermesUserState() } : {}),
  });
}

/**
 * Put a launch plan's files and symlinks on disk. A retry rewrites them: the
 * same runs/<id> is reused, and a link from the previous attempt is replaced
 * (only a link or a file — never a directory someone put there).
 */
export function writeLaunchFiles(plan: LaunchPlan): void {
  for (const f of plan.files) {
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content);
    if (f.mode !== undefined) fs.chmodSync(f.path, f.mode); // writeFileSync's mode only applies to a new file
  }
  for (const l of plan.links ?? []) {
    fs.mkdirSync(path.dirname(l.path), { recursive: true });
    try {
      const st = fs.lstatSync(l.path);
      if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(l.path);
    } catch {
      // nothing there yet
    }
    fs.symlinkSync(l.target, l.path);
  }
}

/** Waits in the prompt phase; mutable so tests need not sit through them. */
export const dispatchTiming = {
  /** after interactive_ready, unless the adapter says otherwise */
  settleMs: PROMPT_SETTLE_MS,
  /** after answering a dialog, before looking again */
  dialogMs: 2000,
  /** how long a submitted prompt has to show up */
  verifyMs: 10_000,
  verifyPollMs: 1000,
  /** a prompt seen on screen must still be there this much later */
  confirmMs: 4000,
  /** multiplies an adapter's own promptSettleMs (tests shrink it) */
  adapterSettleScale: 1,
  /** how long a ready agent may keep its terminal line-buffered (hermes, fresh home: ~20s live) */
  rawTtyMs: 90_000,
  rawTtyPollMs: 1000,
};

async function readScreen(
  ctx: DispatcherCtx,
  paneId: string,
  source: "visible" | "recent" = "visible",
  lines = 60,
): Promise<string> {
  try {
    return extractText(await ctx.herdr.request<Record<string, unknown>>("pane.read", {
      pane_id: paneId, source, lines,
    }));
  } catch {
    return "";
  }
}

/** Answer whatever known dialog is on screen now; a few rounds, for dialogs that chain. */
async function answerLateDialogs(
  ctx: DispatcherCtx,
  taskId: string,
  paneId: string,
  rules: DialogRule[],
): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const dialog = resolveDialog(await readScreen(ctx, paneId), rules);
    if (!dialog) return;
    log(ctx, `task ${taskId}: confirming ${dialog.rule.name} dialog after ready in ${paneId} (${dialog.keys.join(" ")})`);
    await ctx.herdr.request("pane.send_keys", { pane_id: paneId, keys: dialog.keys });
    await sleep(dispatchTiming.dialogMs);
  }
}

/**
 * One atomic submit: agent.prompt sends the text AND the encoded Enter,
 * honouring the pane's live bracketed-paste mode. Retried only for
 * agent_not_ready — the registration can lag the readiness flag by a beat, and
 * every other error means this pane is not going to take a prompt.
 */
async function submitPrompt(ctx: DispatcherCtx, taskId: string, paneId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ctx.herdr.request("agent.prompt", { target: paneId, text: pointerPrompt(taskId) });
      return true;
    } catch (err) {
      log(ctx, `task ${taskId}: agent.prompt attempt ${attempt + 1} failed: ${(err as Error).message}`);
      if ((err as HerdrError).code !== "agent_not_ready") return false;
      await sleep(1500);
    }
  }
  return false;
}

/** Non-empty lines at the bottom of a screen that count as the agent's input area. */
export const INPUT_REGION_LINES = 8;

/**
 * Is the LAST occurrence of `needle` (matched whitespace-stripped, since pane
 * text hard-wraps) inside the bottom INPUT_REGION_LINES non-empty lines — i.e.
 * text still sitting in the input box? In a submitted transcript the agent's
 * own output follows the user message, pushing it up out of that region.
 */
export function needleInInput(screen: string, needle: string, bottomLines = INPUT_REGION_LINES): boolean {
  const lines = screen.split("\n").map((l) => l.replace(/\s+/g, "")).filter(Boolean);
  // where each line starts in the concatenation, to map a match back to a line
  const starts: number[] = [];
  let joined = "";
  for (const l of lines) {
    starts.push(joined.length);
    joined += l;
  }
  const at = joined.lastIndexOf(needle);
  if (at < 0) return false;
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1]! <= at) line++;
  return line >= lines.length - bottomLines;
}

/**
 * Is the pane's terminal in raw mode, i.e. is the agent itself reading keys?
 * true = raw, false = still canonical (line discipline cooking input), null =
 * cannot tell. Mutable so tests can script it.
 *
 * Why it matters (live, hermes 2026-12-11): herdr reports interactive_ready
 * the moment the process is up, but a hermes on a fresh HERMES_HOME spends
 * ~20s preparing its runtime with the tty still canonical + ICRNL. A prompt
 * sent then is echoed by the kernel (so it LOOKS like it is in the input box),
 * and its Enter — CR — is turned into LF, which hermes reads as Ctrl+J =
 * "insert newline". Depending on timing the line is then handed to hermes as
 * text + newlines (sits unsent) or flushed when it switches to raw (lost).
 * `ps` and `stty` are absolute: launchd's PATH is not a login shell's.
 */
export const ttyProbe = {
  async raw(ctx: DispatcherCtx, paneId: string): Promise<boolean | null> {
    let pid: unknown;
    try {
      const res = await ctx.herdr.request<Record<string, unknown>>("pane.process_info", { pane_id: paneId });
      pid = (res.process_info as { shell_pid?: unknown } | undefined)?.shell_pid;
    } catch {
      return null;
    }
    if (typeof pid !== "number" || !Number.isInteger(pid)) return null;
    const ps = spawnSync("/bin/ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const tty = ps.stdout?.trim();
    if (ps.status !== 0 || !tty || !/^tty\w+$/.test(tty)) return null; // "??" = no terminal
    const st = spawnSync("/bin/stty", ["-f", `/dev/${tty}`, "-a"], { encoding: "utf8", timeout: 2000 });
    if (st.status !== 0 || !st.stdout) return null;
    const flags = st.stdout.split(/\s+/);
    if (flags.includes("-icanon")) return true;
    if (flags.includes("icanon")) return false;
    return null;
  },
};

/**
 * Wait (bounded) until the agent has put its terminal in raw mode, so keys
 * reach it as sent. Unknown or timed out = go ahead: today's behaviour, and an
 * agent the probe cannot read must not be held up by it.
 */
async function awaitRawTty(ctx: DispatcherCtx, taskId: string, paneId: string): Promise<void> {
  const started = Date.now();
  let waited = false;
  for (;;) {
    const raw = await ttyProbe.raw(ctx, paneId);
    if (raw !== false) {
      if (waited) log(ctx, `task ${taskId}: terminal of ${paneId} went raw after ${Math.round((Date.now() - started) / 1000)}s`);
      return;
    }
    if (Date.now() - started >= dispatchTiming.rawTtyMs) {
      log(ctx, `task ${taskId}: terminal of ${paneId} still line-buffered after ${Math.round(dispatchTiming.rawTtyMs / 1000)}s; sending anyway`);
      return;
    }
    if (!waited) log(ctx, `task ${taskId}: ${paneId} reports ready but its terminal is still line-buffered; waiting for the agent to read keys`);
    waited = true;
    await sleep(dispatchTiming.rawTtyPollMs);
  }
}

/** Where a submit log stood before the prompt went in: only growth past it counts. */
export interface SubmitMark {
  file: string;
  offset: number;
}

export function markSubmitLog(file: string | undefined): SubmitMark | undefined {
  if (!file) return undefined;
  try {
    return { file, offset: fs.statSync(file).size };
  } catch {
    return { file, offset: 0 }; // not written yet: the first submit creates it
  }
}

/** true = submitted, false = not (yet), null = no witness / unreadable. */
export function submittedPer(mark: SubmitMark | undefined, needle: string): boolean | null {
  if (!mark) return null;
  try {
    const buf = fs.readFileSync(mark.file);
    return buf.subarray(mark.offset).toString("utf8").replace(/\s+/g, "").includes(needle);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** Bare Enters a prompt left sitting in the input gets before the task is blocked on it. */
export const ENTER_ATTEMPTS = 3;

/**
 * - taken: evidence the agent has it
 * - lost:  not there to submit (never arrived, or wiped) — safe to type again
 * - stuck: sitting unsent in the input after ENTER_ATTEMPTS bare Enters
 */
export type PromptOutcome = "taken" | "lost" | "stuck";

/**
 * Did the agent take the prompt? Evidence is herdr reading the agent
 * `working`, the adapter's submit log growing with it (hermes), or — where
 * there is no log — the prompt's own text on screen, compared
 * whitespace-stripped since pane text hard-wraps. `<id>/prompt.md` is what is
 * looked for: the task id alone is in a worktree's path, which banners print.
 *
 * A screen match must PERSIST: hermes showed the pointer text and then wiped
 * it (live) — an instant match passed a prompt that was never run. So the text
 * is looked for again `confirmMs` later in the pane's RECENT history; gone =
 * lost. Text still sitting in the input is never re-typed (a second
 * agent.prompt is a second task): it gets bare Enters, each checked, at most
 * ENTER_ATTEMPTS, and is `stuck` after that.
 * (`working` is no evidence at all for hermes — herdr 0.9.5 reads it idle
 * while it works — but it costs nothing where it is true.)
 */
export async function promptTaken(
  ctx: DispatcherCtx,
  taskId: string,
  paneId: string,
  mark?: SubmitMark,
): Promise<PromptOutcome> {
  const needle = `${taskId}/prompt.md`;
  const onScreen = (text: string) => text.replace(/\s+/g, "").includes(needle);
  // working only: `done` is idle in a tab nobody has focused (a pane made with
  // focus:false can read it from boot) and `blocked` is what a startup dialog
  // reads — neither says the prompt arrived
  const isWorking = async () => {
    try {
      const res = await ctx.herdr.request<Record<string, unknown>>("agent.get", { target: paneId });
      return ((res.agent ?? res) as { agent_status?: string }).agent_status === "working";
    } catch {
      return false; // unreadable this round
    }
  };
  const taken = async () => (await isWorking()) || submittedPer(mark, needle) === true;
  const until = Date.now() + dispatchTiming.verifyMs;
  for (;;) {
    if (await taken()) return "taken";
    if (onScreen(await readScreen(ctx, paneId))) {
      await sleep(dispatchTiming.confirmMs);
      if (await taken()) return "taken";
      if (!onScreen(await readScreen(ctx, paneId, "recent", 400))) return "lost"; // wiped
      if (!needleInInput(await readScreen(ctx, paneId), needle)) {
        // Above the input: a submitted message — unless the log says it never
        // was, i.e. a canonical tty's echo that the agent then flushed (live).
        return submittedPer(mark, needle) === false ? "lost" : "taken";
      }
      return await enterUntilSubmitted(ctx, taskId, paneId, needle, isWorking, mark);
    }
    if (Date.now() >= until) return "lost";
    await sleep(dispatchTiming.verifyPollMs);
  }
}

/**
 * The prompt is sitting in the input box. A bare Enter is the remedy, never a
 * re-type — but checked: hermes turned the first one into a newline (see
 * ttyProbe) and sat there until a human pressed Enter (live, 2 of 3 tasks).
 * The Enters are confirmMs apart, far past hermes's 450ms double-Enter (which
 * interrupts a busy turn).
 */
async function enterUntilSubmitted(
  ctx: DispatcherCtx,
  taskId: string,
  paneId: string,
  needle: string,
  isWorking: () => Promise<boolean>,
  mark: SubmitMark | undefined,
): Promise<PromptOutcome> {
  for (let n = 1; n <= ENTER_ATTEMPTS; n++) {
    await awaitRawTty(ctx, taskId, paneId);
    log(ctx, `task ${taskId}: prompt still in the input of ${paneId}; pressing Enter (${n}/${ENTER_ATTEMPTS})`);
    await ctx.herdr.request("pane.send_keys", { pane_id: paneId, keys: ["Enter"] });
    await sleep(dispatchTiming.confirmMs);
    if (await isWorking()) return "taken";
    const logged = submittedPer(mark, needle);
    if (logged === true) {
      log(ctx, `task ${taskId}: prompt submitted after Enter ${n}`);
      return "taken";
    }
    if (!needleInInput(await readScreen(ctx, paneId), needle)) {
      // left the input: submitted, unless the log says otherwise — then the
      // input was cleared without sending, and typing it again is safe
      if (logged === false) return "lost";
      log(ctx, `task ${taskId}: prompt left the input after Enter ${n}`);
      return "taken";
    }
  }
  return "stuck";
}

/**
 * Spawn a pane for the task, inject the pointer prompt, mark running.
 * The task stays `queued` until the very last step so a crash mid-dispatch
 * leaves a cleanly redispatable task (half-spawned panes are adopted by
 * reconcile via the session-start hook's paneId write).
 */
export async function dispatchTask(ctx: DispatcherCtx, task: Task): Promise<void> {
  log(ctx, `dispatching ${task.id} "${task.title}" -> ${task.repo}${task.agent === "claude" ? "" : ` (${task.agent})`}`);
  writeRunArtifacts(task);

  const adapter = adapterFor(task.agent);
  let cwd = task.repo;
  let wt: WorktreeResult | undefined;
  if (task.worktree) {
    const res = await ensureWorktree(ctx, task);
    if ("error" in res) {
      requeueOrFail(ctx, task.id, res.error);
      return;
    }
    wt = res;
    cwd = wt.path;

    // Before the agent, never after: a session started on a checkout missing
    // its .env burns the night discovering that. Runs on the reopen path too,
    // which is why the config asks for an idempotent script.
    const settings = worktreeSettingsFor(ctx.config, task.repo);
    const hook = await runPostCreate({
      script: settings.postCreate,
      timeoutSec: settings.postCreateTimeoutSec,
      cwd,
      env: {
        COLLIE_REPO: task.repo,
        COLLIE_WORKTREE: cwd,
        COLLIE_BRANCH: wt.branch,
        COLLIE_TASK_ID: task.id,
      },
      logPath: path.join(runsDir(task.id), "post_create.log"),
    });
    if (!hook.ok) {
      if (wt.rootPaneId) await closeHalfSpawnedPane(ctx, task.id, wt.rootPaneId);
      requeueOrFail(ctx, task.id, hook.reason ?? "post_create failed");
      return;
    }
    log(ctx, `task ${task.id}: worktree ${cwd} (workspace ${wt.workspaceId})`);
  }

  let plan: LaunchPlan;
  try {
    plan = launchFor(task, cwd, ctx.config);
    writeLaunchFiles(plan);
  } catch (err) {
    if (wt?.rootPaneId) await closeHalfSpawnedPane(ctx, task.id, wt.rootPaneId);
    requeueOrFail(ctx, task.id, `launch_failed: ${(err as Error).message}`);
    return;
  }
  // collie's own identity vars last: an adapter must not be able to rename the task
  const env: Record<string, string> = {
    ...plan.env,
    ...collieEnvFor(task),
  };

  // worktree.create takes neither cwd nor env for its shell, so its root pane
  // can never be the task's pane — a tab of our own gets both.
  const target: SpawnTarget = wt
    ? { workspaceId: wt.workspaceId, ownedRootPaneId: wt.rootPaneId }
    : await resolveWorkspace(ctx, cwd, env);
  const workspaceId = target.workspaceId;

  let paneId: string;
  let tabId: string | undefined;
  try {
    ({ paneId, tabId } = await createTaskPane(ctx, task, cwd, env, target));
  } catch (err) {
    requeueOrFail(ctx, task.id, `pane_failed: ${(err as Error).message}`);
    return;
  }
  // The bare shell a workspace we created came with has served its purpose.
  if (target.ownedRootPaneId && target.ownedRootPaneId !== paneId) {
    try {
      await ctx.herdr.request("pane.close", { pane_id: target.ownedRootPaneId });
    } catch (closeErr) {
      log(ctx, `task ${task.id}: could not close root pane ${target.ownedRootPaneId}: ${(closeErr as Error).message}`);
    }
  }

  const tracker = trackPane(ctx, task.id, paneId);

  // agent.start launches the agent in that pane and returns only once herdr sees
  // it interactive, so the old poll-for-idle loop is gone — but the readiness
  // it waits for is exactly what the folder-trust dialog withholds, hence the
  // concurrent watcher.
  const readyMs = ctx.config.dispatch.readyTimeoutSec * 1000;
  const deadline = Date.now() + readyMs;
  for (;;) {
    try {
      await ctx.herdr.request("agent.start", {
        name: task.id, // names must be unique among live agents and match [a-z][a-z0-9_-]{0,31}; labels carry the title
        kind: adapter.herdrKind,
        pane_id: paneId,
        // native agent flags: 0.8.0 launches the agent itself, argv is gone
        args: plan.args,
        timeout_ms: readyMs,
      }, { timeoutMs: readyMs + 15_000 });
      break;
    } catch (err) {
      // A pane counts as "an available shell" only once its login shell has
      // reached its prompt — a fat zshrc takes a beat, and agent.start refuses
      // with agent_pane_busy until then. Retry instead of guessing a delay.
      if (START_RETRYABLE.has((err as HerdrError).code) && Date.now() < deadline && !tracker.exited) {
        await sleep(1000);
        continue;
      }
      await closeHalfSpawnedPane(ctx, task.id, paneId);
      requeueOrFail(ctx, task.id, `spawn_failed: ${(err as Error).message}`);
      return;
    }
  }

  // agent.start returns as soon as the launch is under way, so readiness is
  // still ours to establish. Readiness is `interactive_ready` on an agent
  // record carrying OUR name — that is exactly what agent.prompt demands
  // ("not an active named agent" otherwise). Never `agent_status`: it is
  // screen-scraped, and a pane whose shell is merely idle reads idle too.
  // Startup dialogs are answered here, and only the ones the adapter knows
  // (folder trust: queueing a task for a repo IS the trust decision). The
  // resolver places the cursor itself — a blind Enter on claude 2.1.332's
  // trust dialog picks "No, exit" — and an unrecognised dialog is left alone
  // to time out rather than guessed at.
  let ready = false;
  let screen = "";
  while (Date.now() < deadline && !tracker.exited) {
    let info: { name?: string; interactive_ready?: boolean } = {};
    screen = "";
    try {
      const res = await ctx.herdr.request<Record<string, unknown>>("agent.get", { target: paneId });
      info = (res.agent ?? res) as typeof info;
      const read = await ctx.herdr.request<Record<string, unknown>>("pane.read", {
        pane_id: paneId, source: "visible", lines: 40,
      });
      screen = extractText(read);
    } catch {
      // not detected / not readable yet
    }
    const dialog = resolveDialog(screen, adapter.dialogs);
    if (dialog) {
      log(ctx, `task ${task.id}: confirming ${dialog.rule.name} dialog in ${paneId} (${dialog.keys.join(" ")})`);
      await ctx.herdr.request("pane.send_keys", { pane_id: paneId, keys: dialog.keys });
    } else if (info.name === task.id && info.interactive_ready === true) {
      ready = true;
      break;
    }
    await sleep(2000);
  }
  if (!ready) {
    // The last screen is the only record of WHY — most often a dialog no rule
    // knows. Kept for the morning; the pane itself is about to be closed.
    try {
      fs.writeFileSync(path.join(runsDir(task.id), "spawn-screen.txt"), screen);
    } catch {
      // diagnostics only
    }
    await closeHalfSpawnedPane(ctx, task.id, paneId);
    requeueOrFail(ctx, task.id, "spawn_timeout");
    return;
  }
  // herdr's ready is the process being up, not the agent reading keys: wait
  // for raw mode first, or the Enter arrives as a newline (see ttyProbe).
  await awaitRawTty(ctx, task.id, paneId);
  // Give the agent's input box a beat to accept text after detection — per
  // adapter, since hermes reports ready well before its input takes text.
  await sleep(
    adapter.promptSettleMs !== undefined
      ? adapter.promptSettleMs * dispatchTiming.adapterSettleScale
      : dispatchTiming.settleMs,
  );
  // pi and hermes report interactive_ready WHILE a blocking dialog is still up
  // (live), so the readiness loop's dialog pass is not the last word.
  await answerLateDialogs(ctx, task.id, paneId, adapter.dialogs);

  // agent.prompt answering `agent_prompted` is not proof: hermes swallowed a
  // first prompt that herdr reported submitted, leaving an idle session with
  // the placeholder still in its input (live). So the prompt must show up —
  // once more if lost, and never a third time: a resend onto a prompt that WAS
  // taken would hand the agent the task twice.
  const submitLog = adapter.submitLog?.(runsDir(task.id));
  let mark = markSubmitLog(submitLog);
  if (!(await submitPrompt(ctx, task.id, paneId))) {
    await closeHalfSpawnedPane(ctx, task.id, paneId);
    requeueOrFail(ctx, task.id, "inject_failed");
    return;
  }
  let outcome = await promptTaken(ctx, task.id, paneId, mark);
  if (outcome === "lost") {
    log(ctx, `task ${task.id}: no sign the prompt was taken in ${paneId}; sending it once more`);
    await answerLateDialogs(ctx, task.id, paneId, adapter.dialogs);
    await awaitRawTty(ctx, task.id, paneId);
    mark = markSubmitLog(submitLog);
    if (!(await submitPrompt(ctx, task.id, paneId))) {
      await closeHalfSpawnedPane(ctx, task.id, paneId);
      requeueOrFail(ctx, task.id, "inject_failed");
      return;
    }
    outcome = await promptTaken(ctx, task.id, paneId, mark);
    if (outcome === "lost") {
      // Not a failure we can act on without risking a double task: the idle
      // watchdog routes a session that never started to review.
      log(ctx, `task ${task.id}: still no sign of the prompt after resending; leaving it to the watchdog`);
    }
  }

  // The fresh checkout's HEAD is the branch's fork point. Recorded now because
  // afterwards there is nothing left to compare against: a branch that never
  // got a commit and one whose commits were merged both read as "contained in
  // HEAD" (see branches.ts).
  const base = task.worktree ? headCommit(cwd) : null;
  transition(
    task.id,
    "running",
    {
      paneId, tabId, workspaceId,
      ...(task.worktree ? { worktreePath: cwd } : {}),
      ...(base ? { baseCommit: base } : {}),
    },
    { source: "dispatcher" },
  );
  await reportStatus(ctx, task.id, paneId, "▶ running");
  log(ctx, `task ${task.id} running in pane ${paneId}`);

  // Everything a task's origin is owed once it is actually running — and no
  // earlier, since a queued task may sit all evening behind presence or the
  // quota gate. After the transition, and behind its own catch: the session is
  // up, and a third-party API must not be able to unmake that.
  try {
    for (const w of await announceStart(ctx.config.linear, task.origin, task.id, task.branch)) {
      log(ctx, `linear: ${w}`);
    }
  } catch (err) {
    log(ctx, `linear: announce failed for ${task.id} (${(err as Error).message})`);
  }

  if (outcome === "stuck") await blockOnUnsentPrompt(ctx, task.id, paneId);
}

export const UNSENT_PROMPT_QUESTION =
  `The task prompt is still sitting unsent in the agent's input after ${ENTER_ATTEMPTS} Enters — open the pane and press Enter.`;

/**
 * The prompt would not go in. Blocked, with a question saying so, rather than
 * left "running" for the idle watchdog to find hours later. It is recorded as
 * running first so the pane is on the task: the human's way in is the jump,
 * and the session's first stop hook (or herdr reading it working) is what
 * moves it on — herdr reading idle does not, since the question is set
 * (signals.ts).
 */
async function blockOnUnsentPrompt(ctx: DispatcherCtx, taskId: string, paneId: string): Promise<void> {
  try {
    transition(taskId, "blocked", { question: UNSENT_PROMPT_QUESTION }, { source: "dispatcher" });
  } catch (err) {
    // a hook moved it first (the prompt went in after all)
    log(ctx, `task ${taskId}: not blocked on the unsent prompt (${(err as Error).message})`);
    return;
  }
  log(ctx, `task ${taskId}: prompt still unsent in ${paneId} after ${ENTER_ATTEMPTS} Enters -> blocked`);
  await reportStatus(ctx, taskId, paneId, "❓ prompt unsent");
  try {
    await ctx.herdr.request("notification.show", {
      title: "collie",
      body: `${taskId}: the prompt is stuck in the agent's input — press Enter in its pane`,
      sound: "request",
    });
  } catch {
    // best-effort
  }
}

/** Thin wrapper over core's reporter: the dispatcher owns the client, not the shape. */
export async function reportStatus(ctx: DispatcherCtx, taskId: string, paneId: string, status: string): Promise<void> {
  await reportTaskMetadata(ctx.herdr, taskId, paneId, status);
}

/** pane.read result shape (verified 0.7.1): { type: "pane_read", read: { text } } */
export function extractText(readResult: Record<string, unknown>): string {
  const read = readResult.read as Record<string, unknown> | undefined;
  if (read && typeof read.text === "string") return read.text;
  if (typeof readResult.text === "string") return readResult.text;
  return "";
}
