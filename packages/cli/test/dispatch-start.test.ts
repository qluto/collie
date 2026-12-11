import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_CONFIG, HerdrError, createTask, getTask, runsDir, type AgentKind, type HerdrClient, type Task } from "@collie/core";
import { createCtx } from "../src/dispatcher/ctx.ts";
import {
  ENTER_ATTEMPTS, UNSENT_PROMPT_QUESTION, dispatchTask, dispatchTiming, needleInInput, ttyProbe,
} from "../src/dispatcher/dispatch.ts";

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), "collie-start-repo-"));
spawnSync("git", ["init", "-q"], { cwd: REPO });
const FIXTURES = path.resolve(import.meta.dir, "..", "..", "core", "test", "fixtures", "dialogs");

const saved = { ...dispatchTiming };
const savedProbe = ttyProbe.raw;
beforeEach(() => {
  process.env.COLLIE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "collie-start-"));
  Object.assign(dispatchTiming, {
    settleMs: 10, dialogMs: 10, verifyMs: 200, verifyPollMs: 20, confirmMs: 20, adapterSettleScale: 0.001,
    rawTtyMs: 500, rawTtyPollMs: 10,
  });
  ttyProbe.raw = async () => null; // never a real ps/stty against a fake pane
});

afterAll(() => {
  Object.assign(dispatchTiming, saved);
  ttyProbe.raw = savedProbe;
  fs.rmSync(REPO, { recursive: true, force: true });
});

interface FakeOpts {
  /** agent.start refuses this many times with startCode */
  startFailures?: number;
  startCode?: string;
  /** this many submitted prompts vanish (agent stays idle, nothing on screen) */
  lostPrompts?: number;
  /** a dialog that appears only AFTER herdr reports interactive_ready, until answered */
  lateDialog?: string;
}

/** A herdr that is ready at once; what happens around the prompt is scripted. */
function fakeHerdr(taskId: () => string, o: FakeOpts = {}) {
  const calls: string[] = [];
  const keys: string[][] = [];
  let startLeft = o.startFailures ?? 0;
  let lostLeft = o.lostPrompts ?? 0;
  let taken = false;
  let readyReported = false;
  let dialogUp = !!o.lateDialog;
  const herdr = {
    request: async (method: string, params?: Record<string, unknown>) => {
      calls.push(method);
      switch (method) {
        case "workspace.create":
          return { workspace: { workspace_id: "w1" }, root_pane: { pane_id: "w1:p1" }, tab: { tab_id: "w1:t1" } };
        case "agent.start":
          if (startLeft-- > 0) throw new HerdrError(o.startCode ?? "agent_start_input_failed", "not ready yet");
          return {};
        case "agent.get":
          readyReported = true;
          return { agent: { name: taskId(), interactive_ready: true, agent_status: taken ? "working" : "idle" } };
        case "pane.read":
          // the dialog only shows once ready has been reported, like pi/hermes
          if (dialogUp && readyReported && calls.filter((m) => m === "pane.read").length > 1) {
            return { read: { text: o.lateDialog } };
          }
          return { read: { text: "" } };
        case "pane.send_keys":
          keys.push(params!.keys as string[]);
          dialogUp = false;
          return {};
        case "agent.prompt":
          if (dialogUp) throw new Error("prompted into a dialog");
          if (lostLeft-- > 0) return {}; // herdr says prompted; the agent never saw it
          taken = true;
          return {};
        default:
          return {};
      }
    },
    subscribe: () => ({ close() {} }),
  } as unknown as HerdrClient;
  return { herdr, calls, keys };
}

function newTask(agent: AgentKind = "codex") {
  return createTask({ title: agent, repo: REPO, prompt: "p", agent, worktree: false });
}

const count = (calls: string[], m: string) => calls.filter((c) => c === m).length;

describe("dispatch: agent.start refusals that clear once the shell settles", () => {
  // herdr types the launch command into the shell; before zsh's line editor is
  // up the tty is canonical with a 1024-byte line limit (live, codex)
  test("agent_start_input_failed is retried, not burned as an attempt", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id, { startFailures: 1 });
    ctx.herdr = herdr;

    await dispatchTask(ctx, t);

    const after = getTask(t.id)!;
    expect(after.status).toBe("running");
    expect(after.attempts).toBe(0);
    expect(count(calls, "agent.start")).toBe(2);
    expect(calls).not.toContain("pane.close");
    // the codex hook wrapper was written executable
    const wrapper = path.join(process.env.COLLIE_HOME!, "runs", t.id, "hook");
    expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
  }, 15_000);

  test("any other agent.start error still fails the attempt", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id, { startFailures: 1, startCode: "agent_name_taken" });
    ctx.herdr = herdr;

    await dispatchTask(ctx, t);

    const after = getTask(t.id)!;
    expect(after.status).toBe("queued");
    expect(after.attempts).toBe(1);
    expect(calls).toContain("pane.close");
  });
});

describe("dispatch: the prompt must be seen to land", () => {
  test("a prompt taken at once is sent once", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id);
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(1);
    expect(getTask(t.id)!.status).toBe("running");
  });

  // hermes: herdr answered agent_prompted, the session stayed idle with its
  // placeholder in the input and the text nowhere on screen
  test("a lost first prompt is sent once more", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id, { lostPrompts: 1 });
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(2);
    expect(getTask(t.id)!.status).toBe("running");
  });

  test("never a third time: a prompt that may have landed is not typed again", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id, { lostPrompts: 5 });
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(2);
    expect(getTask(t.id)!.status).toBe("running"); // the idle watchdog takes it from here
  });

  // `done` is idle in an unfocused tab — a focus:false pane can read it from boot
  test("herdr reading `done` (or `blocked`) is not evidence: the prompt is resent", async () => {
    for (const status of ["done", "blocked"]) {
      const t = newTask();
      const ctx = createCtx(DEFAULT_CONFIG, false);
      const base = fakeHerdr(() => t.id, { lostPrompts: 5 });
      ctx.herdr = {
        ...base.herdr,
        request: async (method: string, params?: Record<string, unknown>) => {
          if (method === "agent.get") {
            await base.herdr.request(method, params);
            return { agent: { name: t.id, interactive_ready: true, agent_status: status } };
          }
          return base.herdr.request(method, params);
        },
      } as unknown as HerdrClient;
      await dispatchTask(ctx, t);
      expect(count(base.calls, "agent.prompt")).toBe(2);
    }
  });

  // hermes (live): the pointer text showed up, then its late init wiped it and
  // only the input placeholder remained — an instant match passed a prompt
  // that never ran
  test("prompt text that appears and then vanishes is not taken: resent once", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const base = fakeHerdr(() => t.id, { lostPrompts: 1 });
    let prompts = 0;
    let shown = false;
    const sources: string[] = [];
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "agent.prompt") prompts++;
        if (method === "pane.read" && prompts === 1) {
          sources.push(String(params?.source));
          if (!shown) {
            shown = true;
            return { read: { text: `❯ Read the file /h/runs/${t.id}/prompt.md and carry out the task` } };
          }
          return { read: { text: "❯ Type / to browse commands…" } };
        }
        return base.herdr.request(method, params);
      },
    } as unknown as HerdrClient;
    await dispatchTask(ctx, t);
    expect(count(base.calls, "agent.prompt")).toBe(2);
    // the confirmation looks deeper than the visible screen
    expect(sources).toContain("recent");
    expect(getTask(t.id)!.status).toBe("running");
  });

  // hermes (live): the paste landed, the Enter was swallowed, and the pointer
  // sat in the input box forever. A bare Enter fixes that; a re-type would not.
  test("prompt text stuck in the input gets one bare Enter, never a second prompt", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const stuck = fs.readFileSync(path.join(FIXTURES, "hermes-input-stuck.txt"), "utf8").replaceAll("t-20261128-6db9", t.id);
    const base = fakeHerdr(() => t.id, { lostPrompts: 5 });
    let entered = false;
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.send_keys") entered = true;
        if (method === "pane.read" && count(base.calls, "agent.prompt") > 0) {
          base.calls.push(method);
          // after the Enter the message moves into the transcript, output below it
          return { read: { text: entered ? `${stuck.split("❯ Read")[0]}user: …${t.id}/prompt.md…\n${"working…\n".repeat(12)}` : stuck } };
        }
        return base.herdr.request(method, params);
      },
    } as unknown as HerdrClient;
    await dispatchTask(ctx, t);
    expect(count(base.calls, "agent.prompt")).toBe(1);
    expect(base.keys).toEqual([["Enter"]]);
    expect(getTask(t.id)!.status).toBe("running");
  });

  test("the prompt's text on screen is evidence enough, even with the agent idle", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const base = fakeHerdr(() => t.id, { lostPrompts: 5 });
    let prompted = false;
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "agent.prompt") prompted = true;
        if (method === "pane.read" && prompted) {
          // hard-wrapped mid-path, as pane text is
          return { read: { text: `❯ Read the file /h/runs/${t.id}/pro\nmpt.md and carry out the task` } };
        }
        return base.herdr.request(method, params);
      },
    } as unknown as HerdrClient;
    await dispatchTask(ctx, t);
    expect(count(base.calls, "agent.prompt")).toBe(1);
  });
});

describe("dispatch: a prompt left unsent in the input", () => {
  const stuckScreen = (id: string) =>
    fs.readFileSync(path.join(FIXTURES, "hermes-input-stuck.txt"), "utf8").replaceAll("t-20261128-6db9", id);
  const submittedScreen = (id: string) => `user: …${id}/prompt.md…\n${"working…\n".repeat(12)}❯ \n`;

  /** The pointer sits in the input until `sendsOn` Enters have gone in (never, if undefined). */
  function stuckUntil(t: Task, sendsOn?: number) {
    const base = fakeHerdr(() => t.id, { lostPrompts: 99 });
    const herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.read" && count(base.calls, "agent.prompt") > 0) {
          base.calls.push(method);
          const sent = sendsOn !== undefined && base.keys.length >= sendsOn;
          return { read: { text: sent ? submittedScreen(t.id) : stuckScreen(t.id) } };
        }
        return base.herdr.request(method, params);
      },
    } as unknown as HerdrClient;
    return { ...base, herdr };
  }

  // hermes (live, 2026-12-11): the first Enter arrived as a newline; only a
  // later Enter sent the message
  test("an Enter that lands as a newline is followed by another, each checked", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls, keys } = stuckUntil(t, 2);
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(1);
    expect(keys).toEqual([["Enter"], ["Enter"]]);
    expect(getTask(t.id)!.status).toBe("running");
  });

  test(`still unsent after ${ENTER_ATTEMPTS} Enters: blocked with a question, never re-typed`, async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls, keys } = stuckUntil(t);
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(1);
    expect(keys).toEqual(Array.from({ length: ENTER_ATTEMPTS }, () => ["Enter"]));
    const after = getTask(t.id)!;
    expect(after.status).toBe("blocked");
    expect(after.run?.question).toBe(UNSENT_PROMPT_QUESTION);
    expect(after.run?.paneId).toBe("w1:p1"); // the human's way in: jump to it
    expect(after.attempts).toBe(0);
    expect(calls).toContain("notification.show");
    expect(calls).not.toContain("pane.close");
  });

  test("no prompt and no Enter while the terminal is still line-buffered", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const base = fakeHerdr(() => t.id);
    const events: string[] = [];
    let probes = 0;
    ttyProbe.raw = async () => {
      const raw = ++probes > 3;
      events.push(raw ? "raw" : "cooked");
      return raw;
    };
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "agent.prompt" || method === "pane.send_keys") events.push(method);
        return base.herdr.request(method, params);
      },
    } as unknown as HerdrClient;
    await dispatchTask(ctx, t);
    expect(events.slice(0, 5)).toEqual(["cooked", "cooked", "cooked", "raw", "agent.prompt"]);
    expect(getTask(t.id)!.status).toBe("running");
  });

  test("a probe that never sees raw mode delays the prompt, it does not stop it", async () => {
    const t = newTask();
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr, calls } = fakeHerdr(() => t.id);
    ttyProbe.raw = async () => false;
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(count(calls, "agent.prompt")).toBe(1);
    expect(getTask(t.id)!.status).toBe("running");
  });
});

describe("dispatch: hermes's history file is the witness", () => {
  /** A fake ~/.hermes, so the per-task home never borrows the real one. */
  async function withUserHome(fn: () => Promise<void>) {
    const realHome = process.env.HOME;
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "collie-userhome-"));
    fs.mkdirSync(path.join(userHome, ".hermes"), { recursive: true });
    process.env.HOME = userHome;
    try {
      await fn();
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(userHome, { recursive: true, force: true });
    }
  }
  const historyOf = (id: string) => path.join(runsDir(id), "hermes-home", ".hermes_history");
  const entry = (id: string) => `\n# 2026-12-11\n+Read the file /h/runs/${id}/prompt.md and carry out the task\n`;

  // the screen cannot tell a sent message from an unsent one here; the log can
  test("Enters go in until the history records the prompt — an earlier attempt's entry does not count", async () => {
    const t = newTask("hermes");
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const stuck = fs.readFileSync(path.join(FIXTURES, "hermes-input-stuck.txt"), "utf8").replaceAll("t-20261128-6db9", t.id);
    const base = fakeHerdr(() => t.id, { lostPrompts: 99 });
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        // a retried task reuses its home: the first attempt's submit is in there
        if (method === "agent.start") fs.writeFileSync(historyOf(t.id), entry(t.id));
        if (method === "pane.read" && count(base.calls, "agent.prompt") > 0) {
          base.calls.push(method);
          return { read: { text: stuck } };
        }
        const res = await base.herdr.request(method, params);
        if (method === "pane.send_keys" && base.keys.length === 2) fs.appendFileSync(historyOf(t.id), entry(t.id));
        return res;
      },
    } as unknown as HerdrClient;
    await withUserHome(() => dispatchTask(ctx, t));
    expect(count(base.calls, "agent.prompt")).toBe(1);
    expect(base.keys).toEqual([["Enter"], ["Enter"]]);
    expect(getTask(t.id)!.status).toBe("running");
  }, 15_000);

  // live: a canonical tty echoed the pointer into the scrollback, then hermes
  // flushed it on going raw — on screen, not in the input, never submitted
  test("echoed above the input but never logged: lost, typed once more", async () => {
    const t = newTask("hermes");
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const base = fakeHerdr(() => t.id, { lostPrompts: 99 });
    ctx.herdr = {
      ...base.herdr,
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.read" && count(base.calls, "agent.prompt") > 0) {
          base.calls.push(method);
          return { read: { text: `Read the file /h/runs/${t.id}/prompt.md and carry out\n${"│ banner │\n".repeat(20)}❯ \n─────\n ☤ model` } };
        }
        const res = await base.herdr.request(method, params);
        if (method === "agent.prompt" && count(base.calls, "agent.prompt") === 2) fs.appendFileSync(historyOf(t.id), entry(t.id));
        return res;
      },
    } as unknown as HerdrClient;
    await withUserHome(() => dispatchTask(ctx, t));
    expect(count(base.calls, "agent.prompt")).toBe(2);
    expect(base.keys).toEqual([]);
    expect(getTask(t.id)!.status).toBe("running");
  }, 15_000);
});

describe("dispatch: dialogs that appear after interactive_ready", () => {
  // pi and hermes report interactive_ready while a blocking dialog is up
  test("pi's trust dialog is answered before the prompt goes in", async () => {
    const t = newTask("pi");
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const dialog = fs.readFileSync(path.join(FIXTURES, "pi-trust.txt"), "utf8");
    const { herdr, calls, keys } = fakeHerdr(() => t.id, { lateDialog: dialog });
    ctx.herdr = herdr;
    await dispatchTask(ctx, t);
    expect(keys).toEqual([["Down", "Down", "Enter"]]);
    expect(calls.indexOf("pane.send_keys")).toBeLessThan(calls.indexOf("agent.prompt"));
    expect(getTask(t.id)!.status).toBe("running");
  });

  test("hermes's per-task home is laid out on disk before the agent starts", async () => {
    const t = newTask("hermes");
    const ctx = createCtx(DEFAULT_CONFIG, false);
    const { herdr } = fakeHerdr(() => t.id);
    ctx.herdr = herdr;
    // a fake user home with a ~/.hermes to borrow from — never the real one
    const realHome = process.env.HOME;
    const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "collie-userhome-"));
    fs.mkdirSync(path.join(userHome, ".hermes", "plugins", "herdr-agent-state"), { recursive: true });
    fs.writeFileSync(path.join(userHome, ".hermes", ".env"), "KEY=1\n");
    fs.writeFileSync(path.join(userHome, ".hermes", "config.yaml"), "model:\n  default: a/b\n  provider: p\n");
    process.env.HOME = userHome;
    try {
      await dispatchTask(ctx, t);
    } finally {
      process.env.HOME = realHome;
    }
    const home = path.join(process.env.COLLIE_HOME!, "runs", t.id, "hermes-home");
    expect(fs.readFileSync(path.join(home, "config.yaml"), "utf8")).toContain("provider: p");
    expect(fs.readlinkSync(path.join(home, ".env"))).toBe(path.join(userHome, ".hermes", ".env"));
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false); // the user has none
    expect(fs.lstatSync(path.join(home, "plugins", "herdr-agent-state")).isSymbolicLink()).toBe(true);
    expect(getTask(t.id)!.status).toBe("running");
    fs.rmSync(userHome, { recursive: true, force: true });
  }, 15_000);
});

describe("needleInInput", () => {
  const stuck = fs.readFileSync(path.join(FIXTURES, "hermes-input-stuck.txt"), "utf8");
  const needle = "t-20261128-6db9/prompt.md";

  test("the live hermes screen: the pointer is still in the input box", () => {
    expect(needleInInput(stuck, needle)).toBe(true);
  });

  test("a submitted message followed by the agent's output is not", () => {
    const transcript = `❯ Read the file /h/runs/${needle} and carry out the task\n${"output line\n".repeat(10)}❯ \n`;
    expect(needleInInput(transcript, needle)).toBe(false);
  });

  test("the LAST occurrence decides, and wrapping does not hide it", () => {
    const wrapped = `old: ${needle}\n${"x\n".repeat(20)}❯ Read /h/runs/t-20261128-6db9/pro\nmpt.md now\n────\nstatus`;
    expect(needleInInput(wrapped, needle)).toBe(true);
    expect(needleInInput("nothing here", needle)).toBe(false);
  });
});
