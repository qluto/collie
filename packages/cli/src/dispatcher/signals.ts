import { adapterFor, listTasks, transition, updateTask } from "@collie/core";
import type { HerdrAgentStatus, Task } from "@collie/core";
import { log, type DispatcherCtx } from "./ctx.ts";

const HEARTBEAT_EVERY_MS = 60_000;

/**
 * What herdr can tell about a task's session that its hooks may not, every
 * tick. Agent-agnostic, keyed off the adapter's capabilities:
 *
 * - session id: a hookless agent (agy) never reports one; herdr learns it as
 *   `agent_session` after the first turn. Taken for ANY agent still missing
 *   one — the hook, when there is one, simply got there first.
 * - heartbeat: herdr reading `working` is activity, so the idle watchdog's
 *   grace measures real inactivity even without a PostToolUse hook. Throttled
 *   like the hook (one task write per minute).
 * - blocked: an agent with no hook that reports waiting-on-a-human
 *   (`reportsBlocked`) is moved to `blocked` when herdr reads its pane as
 *   blocked, and back to `running` when it reads anything settled again —
 *   idle and done included, not only working: there is no stop hook to unblock
 *   it, and a dialog dismissed between two ticks may go straight to idle.
 *   `unknown` is "present but unclassified" and moves nothing. A block with a
 *   question is the dispatcher's (unsent prompt): only `working` ends it.
 */
export async function observeAgents(ctx: DispatcherCtx, now = Date.now()): Promise<void> {
  for (const task of listTasks({ status: ["running", "blocked"] })) {
    const paneId = task.run?.paneId;
    if (!paneId) continue;
    const info = ctx.agents.find((a) => a.pane_id === paneId);
    const status: HerdrAgentStatus | undefined = info?.agent_status ?? ctx.panes.get(task.id)?.lastStatus;
    try {
      const session = info?.agent_session;
      if (!task.run?.sessionId && session?.kind === "id" && session.value) {
        updateTask(task.id, (t) => {
          t.run = { ...t.run, sessionId: session.value };
        });
        log(ctx, `task ${task.id}: session ${session.value} (from herdr)`);
      }

      if (task.status === "running" && status === "working") {
        const last = Date.parse(task.run?.lastHeartbeatAt ?? "") || 0;
        if (now - last >= HEARTBEAT_EVERY_MS) {
          updateTask(task.id, (t) => {
            t.run = { ...t.run, lastHeartbeatAt: new Date(now).toISOString() };
            delete t.run.idleSince;
          });
        }
      }

      if (!adapterFor(task.agent).reportsBlocked) await followBlocked(ctx, task, status, now);
    } catch (err) {
      // a hook moved the task under us (illegal transition) or a write failed:
      // next tick reads fresh state
      log(ctx, `task ${task.id}: herdr signal skipped (${(err as Error).message})`);
    }
  }
}

async function followBlocked(
  ctx: DispatcherCtx,
  task: Task,
  status: HerdrAgentStatus | undefined,
  now: number,
): Promise<void> {
  if (task.status === "running" && status === "blocked") {
    transition(task.id, "blocked", { question: undefined, questionScrapedAt: undefined }, { source: "herdr-status" });
    log(ctx, `task ${task.id}: herdr reads the pane blocked -> blocked`);
    try {
      await ctx.herdr.request("notification.show", {
        title: "collie",
        body: `${task.id} is waiting for input/permission`,
        sound: "request",
      });
    } catch {
      // best-effort
    }
    return;
  }
  // A block that carries a question was not herdr's (herdr's own clears it):
  // the dispatcher's unsent-prompt block on hermes, which herdr reads idle
  // throughout. Only real activity ends that one; its stop hook does too.
  const settled = status === "working" || (!task.run?.question && (status === "idle" || status === "done"));
  if (task.status === "blocked" && settled) {
    // Fresh heartbeat: the idle grace starts now, not when the task last
    // worked before it blocked — otherwise a long block lands straight in review.
    transition(
      task.id,
      "running",
      { question: undefined, questionScrapedAt: undefined, lastHeartbeatAt: new Date(now).toISOString() },
      { source: "herdr-status" },
    );
    log(ctx, `task ${task.id}: herdr reads the pane ${status} -> running`);
  }
}
