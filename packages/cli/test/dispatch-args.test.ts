import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { launchFor } from "../src/dispatcher/dispatch.ts";
import { DEFAULT_CONFIG, type Task } from "@collie/core";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "collie-launch-home-"));
const REPO = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "collie-launch-repo-")));
const WT = path.join(fs.realpathSync(os.tmpdir()), `collie-launch-wt-${process.pid}`);

beforeAll(() => {
  process.env.COLLIE_HOME = HOME;
  const git = (...args: string[]) => spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  git("worktree", "add", "-q", "-b", "collie/t1", WT);
});

afterAll(() => {
  for (const d of [WT, REPO, HOME]) fs.rmSync(d, { recursive: true, force: true });
});

function task(over: Partial<Task>): Task {
  return {
    id: "t1", title: "t", status: "queued", repo: REPO, priority: 100, size: "M", agent: "claude",
    worktree: true, permissionMode: "auto", claudeArgs: [],
    createdAt: "", updatedAt: "", attempts: 0, maxAttempts: 3, rev: 0, prompt: "",
    ...over,
  };
}

const addDirs = (args: string[]) => args.flatMap((v, i) => (v === "--add-dir" ? [args[i + 1]] : []));

describe("launchFor", () => {
  test("claude: no model = no flag; claude picks its own default", () => {
    expect(launchFor(task({}), WT, DEFAULT_CONFIG).args).not.toContain("--model");
  });

  test("claude: a named model rides as --model, verbatim and before claudeArgs", () => {
    const args = launchFor(task({ model: "fable", claudeArgs: ["--model", "opus"] }), WT, DEFAULT_CONFIG).args;
    expect(args.slice(0, 2)).toEqual(["--settings", path.join(HOME, "runs", "t1", "settings.json")]);
    expect(args.slice(-4)).toEqual(["--model", "fable", "--model", "opus"]);
  });

  test("codex in a worktree gets the repo's .git AND the worktree's own admin dir", () => {
    const args = launchFor(task({ agent: "codex" }), WT, DEFAULT_CONFIG).args;
    expect(addDirs(args)).toEqual([HOME, path.join(REPO, ".git"), path.join(REPO, ".git", "worktrees", path.basename(WT))]);
  });

  test("codex without a worktree adds the repo's .git once", () => {
    const args = launchFor(task({ agent: "codex", worktree: false }), REPO, DEFAULT_CONFIG).args;
    expect(addDirs(args)).toEqual([HOME, path.join(REPO, ".git")]);
  });

  test("agy trusts the cwd and may write the repo's .git", () => {
    const plan = launchFor(task({ agent: "agy" }), WT, DEFAULT_CONFIG);
    const s = JSON.parse(plan.files[0]!.content);
    expect(s.trustedWorkspaces).toEqual([WT]);
    expect(s.permissions.allow).toContain(`write_file(${path.join(REPO, ".git")})`);
    expect(s.permissions.allow).toContain(`read_file(${process.execPath})`);
  });
});
