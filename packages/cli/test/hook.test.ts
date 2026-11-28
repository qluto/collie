import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createTask, getTask, transition } from "@collie/core";

const ENTRY = path.resolve(import.meta.dir, "..", "src", "index.ts");

describe("collie hook without a name (codex's wrapper call)", () => {
  test("the event is taken from the payload's hook_event_name", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "collie-hook-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "collie-hook-repo-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    process.env.COLLIE_HOME = home;
    const t = createTask({ title: "codex", repo, prompt: "p", agent: "codex" });
    transition(t.id, "running", { paneId: "w1:p1" }, { source: "test" });

    const res = spawnSync(process.execPath, [ENTRY, "hook"], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "codex-session-1" }),
      env: { ...process.env, COLLIE_HOME: home, COLLIE_TASK_ID: t.id, HERDR_PANE_ID: "w1:p1" },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(getTask(t.id)!.run?.sessionId).toBe("codex-session-1");
    for (const d of [home, repo]) fs.rmSync(d, { recursive: true, force: true });
  });
});
