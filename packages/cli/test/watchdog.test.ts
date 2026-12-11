import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_CONFIG, clearUsageCache, createTask, getTask, readQuotaState, transition, updateTask,
  type AgentKind, type HerdrAgentInfo, type HerdrAgentStatus, type HerdrClient,
} from "@collie/core";
import { createCtx, type DispatcherCtx } from "../src/dispatcher/ctx.ts";
import { watchdog } from "../src/dispatcher/watchdog.ts";
import { observeAgents } from "../src/dispatcher/signals.ts";

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), "collie-wd-repo-"));
spawnSync("git", ["init", "-q"], { cwd: REPO });

beforeEach(() => {
  process.env.COLLIE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "collie-wd-"));
  // the claude path asks ccusage for the block total; never the real one
  process.env.COLLIE_CCUSAGE_BIN = "/nonexistent/ccusage";
  clearUsageCache();
});

afterAll(() => {
  delete process.env.COLLIE_CCUSAGE_BIN;
  clearUsageCache();
});

/** A herdr that answers pane.read with `screen` and records every call. */
function ctxWith(screen: string, agents: HerdrAgentInfo[]): { ctx: DispatcherCtx; calls: string[] } {
  const ctx = createCtx(DEFAULT_CONFIG, false);
  const calls: string[] = [];
  ctx.herdr = {
    request: async (method: string) => {
      calls.push(method);
      return method === "pane.read" ? { read: { text: screen } } : {};
    },
  } as unknown as HerdrClient;
  ctx.agents = agents;
  return { ctx, calls };
}

function agentOn(paneId: string, status: HerdrAgentStatus, sessionId?: string): HerdrAgentInfo {
  return {
    agent: "x", agent_status: status, cwd: "/tmp", pane_id: paneId, tab_id: "t", workspace_id: "w",
    ...(sessionId ? { agent_session: { source: "herdr", kind: "id", value: sessionId } } : {}),
  };
}

function runningTask(agent: AgentKind, paneId: string): string {
  const t = createTask({ title: agent, repo: REPO, prompt: "p", agent });
  transition(t.id, "running", { paneId }, { source: "test" });
  return t.id;
}

describe("watchdog limit scrape per agent", () => {
  test("codex limit text requeues without an attempt and blocks only codex", async () => {
    const id = runningTask("codex", "p1");
    const { ctx, calls } = ctxWith("■ You've hit your usage limit. Try again at 3:45 PM.", [agentOn("p1", "idle")]);
    await watchdog(ctx);
    // the agent is named after the task: a surviving pane would make the retry agent_name_taken
    expect(calls).toContain("pane.close");

    const t = getTask(id)!;
    expect(t.status).toBe("queued");
    expect(t.attempts).toBe(0);
    expect(t.run?.paneId).toBeUndefined();
    const q = readQuotaState();
    expect(q.blockedUntil).toBeUndefined();
    expect(Date.parse(q.agentBlockedUntil!.codex!)).toBeGreaterThan(Date.now());
  });

  test("codex limit without a time backs off instead of guessing", async () => {
    runningTask("codex", "p1");
    const { ctx } = ctxWith("You've hit your usage limit.", [agentOn("p1", "idle")]);
    await watchdog(ctx);
    const until = Date.parse(readQuotaState().agentBlockedUntil!.codex!);
    expect(until - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  test("claude's limit text still writes Anthropic's blockedUntil and nothing else", async () => {
    const id = runningTask("claude", "p1");
    const { ctx, calls } = ctxWith("You've hit your session limit · resets 3:45pm", [agentOn("p1", "idle")]);
    await watchdog(ctx);
    expect(getTask(id)!.status).toBe("queued");
    expect(calls).toContain("pane.close");
    const q = readQuotaState();
    expect(q.blockedUntil).toBeDefined();
    expect(q.agentBlockedUntil).toBeUndefined();
  });

  test("another agent's limit message is not this agent's hit", async () => {
    const id = runningTask("agy", "p1");
    const { ctx } = ctxWith("You've hit your session limit · resets 3:45pm", [agentOn("p1", "idle")]);
    await watchdog(ctx);
    expect(getTask(id)!.status).toBe("running");
    expect(readQuotaState()).toEqual({});
  });
});

describe("herdr-derived signals", () => {
  test("a hookless agent's session id is taken from agent_session", async () => {
    const id = runningTask("agy", "p1");
    const { ctx } = ctxWith("", [agentOn("p1", "working", "uuid-1")]);
    await observeAgents(ctx);
    expect(getTask(id)!.run?.sessionId).toBe("uuid-1");
  });

  test("an id the hook already recorded is not overwritten", async () => {
    const id = runningTask("codex", "p1");
    updateTask(id, (t) => { t.run = { ...t.run, sessionId: "from-hook" }; });
    const { ctx } = ctxWith("", [agentOn("p1", "working", "uuid-1")]);
    await observeAgents(ctx);
    expect(getTask(id)!.run?.sessionId).toBe("from-hook");
  });

  test("working bumps the heartbeat, throttled to one write a minute", async () => {
    const id = runningTask("agy", "p1");
    const { ctx } = ctxWith("", [agentOn("p1", "working")]);
    const t0 = Date.now();
    await observeAgents(ctx, t0);
    const first = getTask(id)!;
    expect(first.run?.lastHeartbeatAt).toBe(new Date(t0).toISOString());
    await observeAgents(ctx, t0 + 30_000);
    expect(getTask(id)!.rev).toBe(first.rev);
    await observeAgents(ctx, t0 + 61_000);
    expect(getTask(id)!.run?.lastHeartbeatAt).toBe(new Date(t0 + 61_000).toISOString());
  });

  test("agy: herdr blocked -> blocked, then idle -> running with a fresh heartbeat", async () => {
    const id = runningTask("agy", "p1");
    const { ctx, calls } = ctxWith("", [agentOn("p1", "blocked")]);
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("blocked");
    expect(calls).toContain("notification.show");

    ctx.agents = [agentOn("p1", "unknown")];
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("blocked"); // unclassified moves nothing

    ctx.agents = [agentOn("p1", "idle")];
    const now = Date.now();
    await observeAgents(ctx, now);
    const t = getTask(id)!;
    expect(t.status).toBe("running");
    expect(t.run?.lastHeartbeatAt).toBe(new Date(now).toISOString());
  });

  // the dispatcher blocks a hermes task whose prompt would not submit; herdr
  // reads hermes idle the whole time, so idle must not undo that block
  test("a block with a question (unsent prompt) survives idle; working ends it", async () => {
    const id = runningTask("hermes", "p1");
    transition(id, "blocked", { question: "prompt unsent" }, { source: "dispatcher" });
    const { ctx } = ctxWith("", [agentOn("p1", "idle")]);
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("blocked");
    ctx.agents = [agentOn("p1", "done")];
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("blocked");
    ctx.agents = [agentOn("p1", "working")];
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("running");
    expect(getTask(id)!.run?.question).toBeUndefined();
  });

  test("claude is unchanged: its Notification hook owns blocked", async () => {
    const id = runningTask("claude", "p1");
    const { ctx } = ctxWith("", [agentOn("p1", "blocked")]);
    await observeAgents(ctx);
    expect(getTask(id)!.status).toBe("running");
  });
});
