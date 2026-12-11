import { describe, expect, test, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_CONFIG, createTask, droppedTasks, getTask, headCommit, refreshBranchScan, transition,
} from "@collie/core";
import { createCtx, type DispatcherCtx } from "../src/dispatcher/ctx.ts";
import { adoptMerged } from "../src/dispatcher/adopt.ts";

let repo: string;

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return (res.stdout ?? "").trim();
}

function commit(cwd: string, file: string): void {
  fs.writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", `add ${file}`);
}

function stubCtx(): DispatcherCtx {
  const ctx = createCtx(DEFAULT_CONFIG, false);
  ctx.herdr = { request: async () => ({}) } as unknown as DispatcherCtx["herdr"];
  return ctx;
}

beforeEach(() => {
  process.env.COLLIE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "collie-adopt-home-"));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "collie-adopt-repo-"));
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "README.md");
});

describe("adoptMerged", () => {
  test("a merge it adopted stays landed after main is rebased past the merge commit", async () => {
    const task = createTask({ title: "t", repo, prompt: "p", worktree: true });
    const wt = `${repo}-wt-${task.id}`;
    git(repo, "worktree", "add", "-q", "-b", `collie/${task.id}`, wt);
    const base = headCommit(wt)!;
    commit(wt, "work.txt");
    transition(task.id, "running", { worktreePath: wt, baseCommit: base });
    transition(task.id, "review");

    // Upstream moved on meanwhile; the human merges with a merge commit.
    git(repo, "branch", "upstream", "main");
    git(repo, "checkout", "-q", "upstream");
    commit(repo, "upstream.txt");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", `collie/${task.id}`);

    await adoptMerged(stubCtx());
    const done = getTask(task.id)!;
    expect(done.status).toBe("done");
    expect(done.run?.landedAt).toBeString();

    // `pull --rebase`: the merge commit is dropped and the work re-hashed, so
    // the branch tip is no longer in main — git alone would call it dropped.
    git(repo, "rebase", "-q", "upstream");
    expect(refreshBranchScan({ maxAgeSec: 0 }).dropped).toEqual([task.id]);
    expect(droppedTasks({ maxAgeSec: 0 })).toEqual([]);
  });
});
