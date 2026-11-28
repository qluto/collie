import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_CONFIG, clearUsageCache, createTask, limitsStatePath, transition, updateTask, writeAgentBlock,
  writeQuotaState, type Config, type HerdrAgentInfo,
} from "@collie/core";
import { createCtx } from "../src/dispatcher/ctx.ts";
import { planTick } from "../src/dispatcher/gates.ts";

/** createTask now refuses a non-repo path; these tests are not about the repo. */
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), "collie-gates-repo-"));
spawnSync("git", ["init", "-q"], { cwd: REPO });

function freshHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collie-gates-"));
  process.env.COLLIE_HOME = dir;
  return dir;
}

/** Always-full window + unreadable ccusage => the quota gate allows (gate.ts). */
function config(dispatch: Partial<Config["dispatch"]>, presence?: Partial<Config["presence"]>): Config {
  return {
    ...DEFAULT_CONFIG,
    dispatch: { ...DEFAULT_CONFIG.dispatch, ...dispatch },
    schedule: { windows: [], defaultMode: "full" },
    presence: { ...DEFAULT_CONFIG.presence, ...presence },
  };
}

/**
 * Force the HID probe to answer "unavailable" (its non-mac path), so the
 * other-agents signal is the only presence input and whoever runs the suite
 * isn't a variable.
 */
function withoutHidProbe<T>(fn: () => T): T {
  const orig = process.platform;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", { value: orig, configurable: true });
  }
}

function workingAgent(paneId: string): HerdrAgentInfo {
  return {
    agent: paneId,
    agent_status: "working",
    cwd: "/tmp",
    pane_id: paneId,
    tab_id: "tab-1",
    workspace_id: "ws-1",
  };
}

function blockedTask(title: string): string {
  const t = createTask({ title, repo: REPO, prompt: "p" });
  transition(t.id, "running", { paneId: `pane-${title}` }, { source: "test" });
  transition(t.id, "blocked", undefined, { source: "test" });
  return t.id;
}

beforeEach(() => {
  freshHome();
  process.env.COLLIE_CCUSAGE_BIN = "/nonexistent/ccusage";
  clearUsageCache();
});

afterAll(() => {
  delete process.env.COLLIE_CCUSAGE_BIN;
  clearUsageCache();
});

describe("planTick WIP accounting", () => {
  test("blocked tasks do not consume the WIP limit", () => {
    blockedTask("q1");
    blockedTask("q2");
    const candidate = createTask({ title: "work", repo: REPO, prompt: "p" });

    const plan = planTick(createCtx(config({ wipLimit: 2, askingLimit: 3 }), false));
    expect(plan.task?.id).toBe(candidate.id);
  });

  test("running tasks still consume it", () => {
    const running = createTask({ title: "r", repo: REPO, prompt: "p" });
    transition(running.id, "running", undefined, { source: "test" });
    createTask({ title: "work", repo: REPO, prompt: "p" });

    const plan = planTick(createCtx(config({ wipLimit: 1, askingLimit: 3 }), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/wip full/);
  });

  test("unanswered questions past asking_limit pause dispatch", () => {
    blockedTask("q1");
    createTask({ title: "work", repo: REPO, prompt: "p" });

    const plan = planTick(createCtx(config({ wipLimit: 2, askingLimit: 1 }), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/asking limit/);
  });
});

describe("planTick start-now", () => {
  test("a start-now task goes out past a paused window and a full WIP", () => {
    const running = createTask({ title: "r", repo: REPO, prompt: "p" });
    transition(running.id, "running", undefined, { source: "test" });
    createTask({ title: "first in line", repo: REPO, prompt: "p" });
    const forced = createTask({ title: "now", repo: REPO, prompt: "p" });
    updateTask(forced.id, (t) => { t.startNow = true; }, { source: "test" });
    const cfg = config({ wipLimit: 1 });
    cfg.schedule = { windows: [], defaultMode: "paused" };

    const plan = planTick(createCtx(cfg, false));
    expect(plan.task?.id).toBe(forced.id);
    expect(plan.decision).toMatch(/start-now/);
  });
});

describe("planTick presence", () => {
  test("someone else's working pane downgrades a full window", () => {
    createTask({ title: "work", repo: REPO, prompt: "p" });
    const ctx = createCtx(config({}, { enabled: true, whenPresent: "conservative" }), false);
    ctx.agents = [workingAgent("pane-someone-else")];

    const plan = withoutHidProbe(() => planTick(ctx));
    expect(plan.mode).toBe("conservative");
    expect(plan.decision).toMatch(/presence: another agent working → conservative/);
  });

  // The reported bug, end to end: a conservative default_mode is the daytime
  // state on a machine whose full window is nightly, and presence used to have
  // nothing to downgrade there — every queued task went out over the human's
  // shoulder. when_present is a ceiling now, so paused actually pauses.
  test("presence pauses dispatch in a conservative window, not just a full one", () => {
    createTask({ title: "work", repo: REPO, prompt: "p" });
    const cfg = config({}, { enabled: true, whenPresent: "paused" });
    cfg.schedule = { windows: [], defaultMode: "conservative" };
    const ctx = createCtx(cfg, false);
    ctx.agents = [workingAgent("pane-someone-else")];

    const plan = withoutHidProbe(() => planTick(ctx));
    expect(plan.mode).toBe("paused");
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toBe("presence: another agent working → paused");
  });

  // A cap that does not bind must not pause anything — but it still has to be
  // visible, or "presence on and inert" reads exactly like "presence off".
  test("a non-binding cap leaves the window alone and says so", () => {
    createTask({ title: "work", repo: REPO, prompt: "p" });
    const cfg = config({}, { enabled: true, whenPresent: "conservative" });
    cfg.schedule = { windows: [], defaultMode: "conservative" };
    const ctx = createCtx(cfg, false);
    ctx.agents = [workingAgent("pane-someone-else")];

    const plan = withoutHidProbe(() => planTick(ctx));
    expect(plan.mode).toBe("conservative");
    expect(plan.decision).toMatch(/^presence: another agent working \(already conservative\); /);
    expect(plan.decision).not.toMatch(/paused/);
  });

  test("our own running task's pane is not 'someone else'", () => {
    const running = createTask({ title: "r", repo: REPO, prompt: "p" });
    transition(running.id, "running", { paneId: "pane-ours" }, { source: "test" });
    createTask({ title: "work", repo: REPO, prompt: "p" });
    const ctx = createCtx(config({}, { enabled: true }), false);
    ctx.agents = [workingAgent("pane-ours")];

    const plan = withoutHidProbe(() => planTick(ctx));
    expect(plan.mode).toBe("full");
    // The stubbed probe reports itself; what must not appear is a downgrade.
    expect(plan.decision).not.toMatch(/another agent working/);
    expect(plan.task).toBeDefined();
  });

  test("disabled presence never touches the mode", () => {
    createTask({ title: "work", repo: REPO, prompt: "p" });
    const ctx = createCtx(config({}), false);
    ctx.agents = [workingAgent("pane-someone-else")];

    const plan = planTick(ctx);
    expect(plan.mode).toBe("full");
    expect(plan.decision).not.toMatch(/presence/);
  });
});

describe("planTick per-agent quota", () => {
  const inAnHour = () => new Date(Date.now() + 3600_000);

  test("claude's blockedUntil holds claude, a queued codex task still dispatches", () => {
    createTask({ title: "claude first", repo: REPO, prompt: "p" });
    const codex = createTask({ title: "codex", repo: REPO, prompt: "p", agent: "codex" });
    writeQuotaState({ blockedUntil: inAnHour().toISOString() });

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task?.id).toBe(codex.id);
  });

  test("a claude-only queue under blockedUntil keeps the old decision", () => {
    createTask({ title: "claude", repo: REPO, prompt: "p" });
    writeQuotaState({ blockedUntil: inAnHour().toISOString() });

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/^limit hit earlier; blocked until /);
  });

  test("Anthropic's limits refusing claude does not stop codex or agy", () => {
    createTask({ title: "claude", repo: REPO, prompt: "p" });
    const agy = createTask({ title: "agy", repo: REPO, prompt: "p", agent: "agy" });
    fs.writeFileSync(limitsStatePath(), JSON.stringify({ sessionPct: 99, weeklyPct: 10, fetchedAt: Date.now() }));

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task?.id).toBe(agy.id);
  });

  test("the claude refusal is the decision when nothing else is queued", () => {
    createTask({ title: "claude", repo: REPO, prompt: "p" });
    fs.writeFileSync(limitsStatePath(), JSON.stringify({ sessionPct: 99, weeklyPct: 10, fetchedAt: Date.now() }));

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/blocked by session limit/);
  });

  test("a codex block holds only codex tasks", () => {
    createTask({ title: "codex", repo: REPO, prompt: "p", agent: "codex" });
    const claude = createTask({ title: "claude", repo: REPO, prompt: "p" });
    writeAgentBlock("codex", inAnHour());

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task?.id).toBe(claude.id);
  });

  test("a codex block with only codex queued says so", () => {
    createTask({ title: "codex", repo: REPO, prompt: "p", agent: "codex" });
    writeAgentBlock("codex", inAnHour());

    const plan = planTick(createCtx(config({}), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/^codex limit hit earlier; blocked until /);
  });

  test("start-now: claude's hard stop holds only a claude task", () => {
    writeQuotaState({ blockedUntil: inAnHour().toISOString() });
    const codex = createTask({ title: "codex now", repo: REPO, prompt: "p", agent: "codex", startNow: true });
    expect(planTick(createCtx(config({}), false)).task?.id).toBe(codex.id);
  });

  test("start-now: a task's own provider block still holds it", () => {
    writeAgentBlock("agy", inAnHour());
    createTask({ title: "agy now", repo: REPO, prompt: "p", agent: "agy", startNow: true });
    const plan = planTick(createCtx(config({}), false));
    expect(plan.task).toBeUndefined();
    expect(plan.decision).toMatch(/held: agy limit hit/);
  });

  test("schedule, WIP and the size cap still hold non-claude agents", () => {
    const running = createTask({ title: "r", repo: REPO, prompt: "p" });
    transition(running.id, "running", undefined, { source: "test" });
    createTask({ title: "codex", repo: REPO, prompt: "p", agent: "codex" });
    expect(planTick(createCtx(config({ wipLimit: 1 }), false)).task).toBeUndefined();

    const cfg = config({ wipLimit: 4 });
    cfg.schedule = { windows: [], defaultMode: "paused" };
    expect(planTick(createCtx(cfg, false)).task).toBeUndefined();
  });

  test("agent blocks merge instead of overwriting each other", () => {
    writeAgentBlock("codex", inAnHour());
    const state = writeAgentBlock("agy", inAnHour());
    expect(Object.keys(state.agentBlockedUntil ?? {}).sort()).toEqual(["agy", "codex"]);
  });
});
