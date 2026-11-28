import * as fs from "node:fs";
import * as path from "node:path";
import {
  adapterFor, getUsage, listTasks, readQuotaState, runsDir, transition, updateTask, writeAgentBlock,
  writeQuotaState,
} from "@collie/core";
import type { Task } from "@collie/core";
import { log, untrackPane, type DispatcherCtx } from "./ctx.ts";
import { extractText, reportStatus, requeueOrFail } from "./dispatch.ts";
import { observeAgents } from "./signals.ts";

/**
 * Route wedged work to a human, every tick:
 * - pane.exited observed by a subscription -> requeue or fail
 * - running task idle past the grace period without a completion callback
 *   -> review + notification (the completion CLI callback is the primary
 *   signal; this is the fallback so nothing hangs silently)
 */
export async function watchdog(ctx: DispatcherCtx): Promise<void> {
  if (ctx.degraded) return;
  await observeAgents(ctx);
  const graceMs = ctx.config.dispatch.idleGraceMin * 60_000;
  const now = Date.now();

  for (const task of listTasks({ status: ["running"] })) {
    const tracker = task.run?.paneId ? ctx.panes.get(task.id) : undefined;

    if (tracker?.exited) {
      requeueOrFail(ctx, task.id, "pane_exited");
      continue;
    }

    const herdrIdle =
      tracker?.lastStatus === "idle" ||
      tracker?.lastStatus === "done" ||
      ctx.agents.find((a) => a.pane_id === task.run?.paneId)?.agent_status === "idle";
    if (!herdrIdle) continue;

    const startedAtMs = Date.parse(task.startedAt ?? "") || 0;
    const lastActivity = Math.max(Date.parse(task.run?.lastHeartbeatAt ?? "") || 0, startedAtMs);

    // Suspiciously fast idle (within 3min of dispatch) or an idle timeout both
    // warrant a limit scrape: Claude prints the reset time on a limit hit.
    const suspiciousEarlyIdle = startedAtMs > 0 && now - startedAtMs < 3 * 60_000;
    const idleTimedOut = lastActivity > 0 && now - lastActivity >= graceMs;
    const paneId = task.run?.paneId;
    if ((suspiciousEarlyIdle || idleTimedOut) && paneId && (await scrapeLimit(ctx, task, paneId))) {
      continue;
    }
    if (!idleTimedOut) continue;

    transition(task.id, "review", undefined, { source: "watchdog" });
    if (paneId) await reportStatus(ctx, task.id, paneId, "⚠ needs review");
    untrackPane(ctx, task.id);
    log(ctx, `task ${task.id} idle ${Math.round((now - lastActivity) / 60000)}min without completion -> review`);
    try {
      await ctx.herdr.request("notification.show", {
        title: "collie",
        body: `${task.id} needs review (went idle without completing)`,
        sound: "request",
      });
    } catch {
      // notification is best-effort
    }
  }

  await scrapeQuestions(ctx);
}

/**
 * Capture the pane text behind every unread blocked task.
 *
 * The Notification hook only carries Claude's generic phrasing ("Claude is
 * waiting for your input") — the actual question is on screen. Hooks must stay
 * under 200ms, so the read rides this 30s tick instead. One shot per block:
 * questionScrapedAt marks the pane as scraped.
 */
export async function scrapeQuestions(ctx: DispatcherCtx): Promise<void> {
  for (const task of listTasks({ status: ["blocked"] })) {
    const paneId = task.run?.paneId;
    if (!paneId || task.run?.questionScrapedAt) continue;
    try {
      const read = await ctx.herdr.request<Record<string, unknown>>("pane.read", {
        pane_id: paneId, source: "visible", lines: 60,
      });
      const dir = runsDir(task.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "question.txt"), extractText(read));
      updateTask(task.id, (t) => {
        t.run = { ...t.run, questionScrapedAt: new Date().toISOString() };
      });
    } catch (err) {
      // one unreadable pane must not cost the other tasks their scrape
      log(ctx, `question scrape failed for ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Without a reset time to trust, a non-claude provider is left alone this long.
 * A constant rather than config: it only applies when the agent printed no
 * parseable time (agy's limit strings were never seen on a live screen, codex's
 * time format is known from a single sample), and the cost of being wrong
 * either way is one requeue — not worth a config key nobody would calibrate.
 */
export const AGENT_LIMIT_BACKOFF_MIN = 60;

/**
 * Read the pane tail and look for the task's agent's limit-reached message. On
 * a hit: hard-stop dispatching THAT PROVIDER's tasks until the reset time the
 * agent itself printed (+jitter), requeue the task WITHOUT consuming an
 * attempt, and notify. Claude's hit is Anthropic's quota.json blockedUntil;
 * codex/agy get their own entry, which gates only their own kind.
 */
export async function scrapeLimit(ctx: DispatcherCtx, task: Task, paneId: string): Promise<boolean> {
  const taskId = task.id;
  const adapter = adapterFor(task.agent);
  let text = "";
  try {
    const read = await ctx.herdr.request<Record<string, unknown>>("pane.read", {
      pane_id: paneId, source: "visible", lines: 60,
    });
    text = extractText(read);
  } catch {
    return false;
  }
  const hit = adapter.detectLimit(text);
  if (!hit) return false;

  const jitterMs = (2 + Math.random() * 3) * 60_000;
  if (adapter.kind === "claude") {
    const fallbackMs = 30 * 60_000; // unparseable reset phrase: cool down 30min
    const until = new Date((hit.resetAt?.getTime() ?? Date.now() + fallbackMs) + jitterMs);
    // Record the observed block total at the moment of the hit so the user can
    // calibrate quota.block_budget_tokens against reality (session limits only).
    const usage = getUsage();
    const prevCeiling = readQuotaState().learnedBlockCeiling;
    writeQuotaState({
      blockedUntil: until.toISOString(),
      lastLimitKind: hit.kind as "session" | "weekly" | "opus",
      ...(hit.kind === "session" && usage.ok
        ? { learnedBlockCeiling: Math.min(usage.blockUsedTokens, prevCeiling ?? Infinity) }
        : {}),
    });
    log(ctx, `LIMIT HIT (${hit.kind}) on ${taskId}: resets "${hit.resetPhrase}" -> blocked until ${until.toISOString()}`);
    await requeueAfterLimit(ctx, taskId, paneId, `${hit.kind} limit hit; queue paused until ${until.toLocaleTimeString()}`);
    return true;
  }

  const until = new Date((hit.resetAt?.getTime() ?? Date.now() + AGENT_LIMIT_BACKOFF_MIN * 60_000) + jitterMs);
  writeAgentBlock(adapter.kind, until);
  log(ctx, `LIMIT HIT (${adapter.kind} ${hit.kind}) on ${taskId}: ${
    hit.resetPhrase ? `resets "${hit.resetPhrase}"` : `no reset time, backing off ${AGENT_LIMIT_BACKOFF_MIN}min`
  } -> ${adapter.kind} blocked until ${until.toISOString()}`);
  await requeueAfterLimit(ctx, taskId, paneId, `${adapter.kind} limit hit; ${adapter.kind} tasks paused until ${until.toLocaleTimeString()}`);
  return true;
}

/**
 * Back to the queue WITHOUT burning an attempt: the task did nothing wrong.
 * The pane is closed too: the agent in it is named after the task, names are
 * server-unique, and a survivor would make the retry die with
 * agent_name_taken — which DOES burn attempts. Closed after the transition, so
 * the session-end hook it may trigger finds the task already queued.
 */
async function requeueAfterLimit(ctx: DispatcherCtx, taskId: string, paneId: string, notice: string): Promise<void> {
  transition(taskId, "queued", { paneId: undefined, tabId: undefined, sessionId: undefined }, { source: "watchdog-limit" });
  untrackPane(ctx, taskId);
  try {
    await ctx.herdr.request("pane.close", { pane_id: paneId });
  } catch (err) {
    log(ctx, `task ${taskId}: pane.close ${paneId} after limit hit failed: ${(err as Error).message}`);
  }
  try {
    await ctx.herdr.request("notification.show", { title: "collie", body: notice, sound: "request" });
  } catch {
    // best-effort
  }
}
