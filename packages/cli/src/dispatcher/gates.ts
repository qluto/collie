import {
  adapterFor, agentBlockedUntil, applyPresence, blockedUntil, getUsage, inputIdleSeconds, limitsAllow, listTasks,
  modeAdmits, quotaAllows, readLimits, readQuotaState, resolveMode,
} from "@collie/core";
import type { AgentKind, QuotaState, ScheduleMode, Task } from "@collie/core";
import type { DispatcherCtx } from "./ctx.ts";

export interface TickPlan {
  mode: ScheduleMode;
  task?: Task;
  decision: string;
}

/**
 * Is some agent working in a pane collie does not own? Screen-scraped status is
 * noisy, but for "someone else is using this machine" a false positive only
 * costs one conservative tick.
 */
function otherAgentsWorking(ctx: DispatcherCtx): boolean {
  const ours = new Set(
    listTasks({ status: ["running", "blocked"] })
      .map((t) => t.run?.paneId)
      .filter((p): p is string => p !== undefined),
  );
  return ctx.agents.some((a) => a.agent_status === "working" && !ours.has(a.pane_id));
}

/** Why a hard stop holds a task; claude's wording predates the other agents. */
function hardStopReason(agent: AgentKind, until: Date): string {
  return agent === "claude"
    ? `limit hit earlier; blocked until ${until.toLocaleString()}`
    : `${agent} limit hit earlier; blocked until ${until.toLocaleString()}`;
}

/**
 * Compose all dispatch gates for one tick:
 * schedule mode -> presence -> WIP -> asking -> candidates -> per-agent quota.
 *
 * The schedule window, presence, WIP, asking_limit and the size cap are about
 * the HUMAN and the machine, so they hold every agent. The limit hard stop and
 * the quota math are about one PROVIDER: Anthropic's percentages, ccusage and
 * quota.json's blockedUntil gate claude tasks only, and a codex/agy limit hit
 * gates only that kind — one provider running dry must not stop the night.
 */
export function planTick(ctx: DispatcherCtx, now = new Date()): TickPlan {
  let mode = resolveMode(ctx.config.schedule, now);
  const quota: QuotaState = readQuotaState();

  // A human's "start this now" outranks every policy gate — those exist to
  // protect a human who just said otherwise. A real limit hit on the task's
  // own provider still stops it: the session would only scrape the same limit
  // and be requeued.
  const forced = listTasks({ status: ["queued"] }).find((t) => t.startNow && !t.run?.paneId);
  if (forced) {
    const hardStop = agentBlockedUntil(forced.agent, quota);
    if (hardStop) {
      const who = forced.agent === "claude" ? "" : `${forced.agent} `;
      return { mode, decision: `start-now ${forced.id} held: ${who}limit hit; blocked until ${hardStop.toLocaleString()}` };
    }
    return { mode, task: forced, decision: `dispatching ${forced.id} (start-now requested)` };
  }

  // Presence post-processes the window's verdict; the probe is one spawnSync
  // per tick and only runs when the feature is on.
  let presence: string | undefined;
  if (ctx.config.presence.enabled) {
    const signals = { idleSec: inputIdleSeconds(), othersWorking: otherAgentsWorking(ctx) };
    const res = applyPresence(mode, signals, ctx.config.presence);
    mode = res.mode;
    presence = res.reason;
  }
  const decide = (decision: string) => (presence ? `${presence}; ${decision}` : decision);

  if (mode === "paused") {
    return { mode, decision: presence ?? "paused by schedule window" };
  }

  const queued = listTasks({ status: ["queued"] }).filter((t) => !t.run?.paneId);

  // Claude's hard stop still ends the tick early when nothing else could run —
  // the pre-multi-agent behaviour, wording included, for a claude-only queue.
  const hardStop = blockedUntil(quota);
  if (hardStop && !queued.some((t) => t.agent !== "claude" && !agentBlockedUntil(t.agent, quota))) {
    return { mode, decision: decide(hardStopReason("claude", hardStop)) };
  }

  // WIP is work in flight only: a task blocked on a question consumes no tokens
  // and no attention until morning, so counting it would let one stuck pane
  // starve the whole night.
  const wip = listTasks({ status: ["running"] }).length;
  if (wip >= ctx.config.dispatch.wipLimit) {
    return { mode, decision: decide(`wip full (${wip}/${ctx.config.dispatch.wipLimit})`) };
  }

  // Blocked tasks are still a backstop: past this many unanswered questions the
  // night has gone sideways and more dispatches just add to the pile.
  const asking = listTasks({ status: ["blocked"] }).length;
  if (asking >= ctx.config.dispatch.askingLimit) {
    return {
      mode,
      decision: decide(`asking limit (${asking}/${ctx.config.dispatch.askingLimit}) — answer questions in the TUI`),
    };
  }

  const cap = ctx.config.quota.conservativeMaxSize;
  const fits = queued.filter((t) => modeAdmits(t, mode, cap));
  if (fits.length === 0) {
    if (queued.length === 0) {
      return { mode, decision: decide(`queue empty (wip ${wip}/${ctx.config.dispatch.wipLimit})`) };
    }
    return {
      mode,
      decision: decide(`no candidate fits ${mode} mode (${queued.length} over size cap ${cap}) — waiting for a full window`),
    };
  }

  // Queue order, skipping what its own provider refuses. Claude's verdict is
  // asked once, for the FIRST claude candidate (as before: a refusal is not a
  // reason to go hunting for a smaller claude task), and only if one exists.
  let claudeVerdict: { allow: boolean; reason: string } | undefined;
  let firstRefusal: string | undefined;
  for (const t of fits) {
    const block = agentBlockedUntil(t.agent, quota);
    if (block) {
      firstRefusal ??= hardStopReason(t.agent, block);
      continue;
    }
    if (!adapterFor(t.agent).anthropicQuota) {
      return { mode, task: t, decision: decide(`dispatching ${t.id} (${t.agent}; claude quota not consulted)`) };
    }
    if (!claudeVerdict) {
      // Anthropic's own percentages when we have a fresh reading (refreshLimits
      // runs at the top of the tick); ccusage's token estimate only as a fallback.
      const limits = readLimits();
      claudeVerdict = limits
        ? limitsAllow(ctx.config.quota, mode, limits, now.getTime())
        : quotaAllows(ctx.config.quota, mode, t.size, getUsage());
    }
    if (!claudeVerdict.allow) {
      firstRefusal ??= claudeVerdict.reason;
      continue;
    }
    return { mode, task: t, decision: decide(`dispatching ${t.id} (${claudeVerdict.reason})`) };
  }
  return { mode, decision: decide(firstRefusal ?? "no dispatchable candidate") };
}
