import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AGENTS, DEFAULT_CONFIG, PROMPT_SETTLE_MS, adapterFor, hookNameForEvent, parseCodexRetryAt, piExtensionSource,
  resolveDialog, resumeCommand, type LaunchInputs, type Task,
} from "../src/index.ts";
import * as YAML from "yaml";

// Screens ASSEMBLED from the lines live-probed 2026-11-28 (herdr 0.9.5, claude
// 2.1.332, codex 0.172.0, agy 1.5.18) — not raw pane.read captures. The option
// lines and cursor placement are as observed; claude's heading and footer are
// filler. Replace with raw captures when available.
const CLAUDE_TRUST = [
  " Do you trust the files in this folder?",
  "",
  " /Users/me/dev/worktrees/app/t-1",
  "",
  " ❯ 1. No, exit",
  "   2. Yes, I trust this folder",
  "",
  " Enter to confirm · Esc to cancel",
].join("\n");

const AGY_TRUST = [
  "Accessing workspace:",
  "/Users/me/dev/worktrees/app/t-1",
  "Do you trust the contents of this project?",
  "> Yes, I trust this folder",
  "  No, exit",
].join("\n");

const CODEX_TRUST = [
  "Folder access",
  "/Users/me/dev/worktrees/app/t-1",
  "Trust this folder? Codex can read, edit, and run files here, … Your trust decision will be saved.",
  "› 1. Trust and continue",
  "  2. Back to Agent Command Center",
  "enter continue · esc back",
].join("\n");

const CODEX_UPDATE = [
  "Update available · 0.167.0 → 0.171.0",
  "› 1. Update now (runs npm install -g @openai/codex)",
  "  2. Skip",
  "  3. Skip until next version",
].join("\n");

const CODEX_HOOKS_REVIEW = "Hooks need review\n› 1. Review hooks  2. Trust all and continue  3. Continue without trusting";

describe("resolveDialog", () => {
  test("claude: cursor on 'No, exit' above the target moves down before Enter", () => {
    const r = resolveDialog(CLAUDE_TRUST, AGENTS.claude.dialogs);
    expect(r?.keys).toEqual(["Down", "Enter"]);
    expect(r?.rule.name).toBe("claude folder-trust");
  });

  test("claude: cursor already on the target is a bare Enter", () => {
    const screen = CLAUDE_TRUST.replace(" ❯ 1. No, exit", "   1. No, exit").replace("   2. Yes", " ❯ 2. Yes");
    expect(resolveDialog(screen, AGENTS.claude.dialogs)?.keys).toEqual(["Enter"]);
  });

  test("claude dialog framed in a box still resolves", () => {
    const boxed = CLAUDE_TRUST.split("\n").map((l) => `│${l.padEnd(60)}│`).join("\n");
    expect(resolveDialog(boxed, AGENTS.claude.dialogs)?.keys).toEqual(["Down", "Enter"]);
  });

  test("agy: Yes is the default -> Enter", () => {
    expect(resolveDialog(AGY_TRUST, AGENTS.agy.dialogs)?.keys).toEqual(["Enter"]);
  });

  test("codex trust: target under the cursor -> Enter; cursor below it -> Up, Enter", () => {
    expect(resolveDialog(CODEX_TRUST, AGENTS.codex.dialogs)?.keys).toEqual(["Enter"]);
    const moved = CODEX_TRUST.replace("› 1. Trust", "  1. Trust").replace("  2. Back", "› 2. Back");
    expect(resolveDialog(moved, AGENTS.codex.dialogs)?.keys).toEqual(["Up", "Enter"]);
  });

  test("codex update: never confirms 'Update now' — moves to Skip, not 'Skip until next version'", () => {
    const r = resolveDialog(CODEX_UPDATE, AGENTS.codex.dialogs);
    expect(r?.rule.name).toBe("codex update");
    expect(r?.keys).toEqual(["Down", "Enter"]);
    const onLast = CODEX_UPDATE.replace("› 1. Update", "  1. Update").replace("  3. Skip until", "› 3. Skip until");
    expect(resolveDialog(onLast, AGENTS.codex.dialogs)?.keys).toEqual(["Up", "Enter"]);
  });

  test("unrecognised screens answer null", () => {
    expect(resolveDialog(CODEX_HOOKS_REVIEW, AGENTS.codex.dialogs)).toBeNull();
    expect(resolveDialog("user@host ~/app %\n> echo hi\n", AGENTS.claude.dialogs)).toBeNull();
    expect(resolveDialog("", AGENTS.agy.dialogs)).toBeNull();
    // another agent's dialog lacks this agent's markers and options
    expect(resolveDialog(AGY_TRUST, AGENTS.codex.dialogs)).toBeNull();
  });

  test("no cursor glyph on any option -> null, never a blind Enter", () => {
    const noCursor = CLAUDE_TRUST.replace(" ❯ 1.", "   1.");
    expect(resolveDialog(noCursor, AGENTS.claude.dialogs)).toBeNull();
  });

  test("a missing option -> null (the cursor cannot be placed among them)", () => {
    const partial = CODEX_UPDATE.replace("  2. Skip\n", "");
    expect(resolveDialog(partial, AGENTS.codex.dialogs)).toBeNull();
  });
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t-1", title: "t", status: "queued", repo: "/r/app", priority: 100, size: "M", agent: "claude",
    worktree: true, permissionMode: "auto", claudeArgs: [],
    createdAt: "", updatedAt: "", attempts: 0, maxAttempts: 3, rev: 0, prompt: "",
    ...over,
  };
}

function inputs(over: Partial<LaunchInputs> = {}): LaunchInputs {
  return {
    task: task(),
    cwd: "/wt/app/t-1",
    collieHome: "/h/.collie",
    installRoot: "/opt/collie",
    bunPath: "/bin/bun",
    cliEntry: "/opt/collie/packages/cli/src/index.ts",
    runDir: "/h/.collie/runs/t-1",
    repoGitCommonDir: "/r/app/.git",
    gitDir: "/r/app/.git/worktrees/t-1",
    config: DEFAULT_CONFIG,
    collieEnv: { COLLIE_TASK_ID: "t-1" },
    ...over,
  };
}

describe("claude launch", () => {
  test("args are the old claudeArgsFor: settings, permission mode, model, claudeArgs last", () => {
    const plan = AGENTS.claude.launch(inputs({ task: task({ model: "fable", claudeArgs: ["--model", "opus"] }) }));
    expect(plan.args).toEqual([
      "--settings", "/h/.collie/runs/t-1/settings.json",
      "--permission-mode", "auto",
      "--model", "fable", "--model", "opus",
    ]);
    expect(plan.env).toEqual({});
  });

  test("no model = no flag", () => {
    expect(AGENTS.claude.launch(inputs()).args).not.toContain("--model");
  });

  test("writes settings.json with the task allow-rule and the five hooks", () => {
    const [file] = AGENTS.claude.launch(inputs()).files;
    expect(file!.path).toBe("/h/.collie/runs/t-1/settings.json");
    const s = JSON.parse(file!.content);
    expect(s.permissions.allow).toEqual(["Bash(/bin/bun /opt/collie/packages/cli/src/index.ts task:*)"]);
    expect(s.permissions.additionalDirectories).toEqual(["/h/.collie/runs/t-1"]);
    expect(Object.keys(s.hooks)).toEqual(["SessionStart", "Stop", "Notification", "PostToolUse", "SessionEnd"]);
    expect(s.hooks.PostToolUse[0].hooks[0].command).toBe("/bin/bun /opt/collie/packages/cli/src/index.ts hook post-tool-use");
  });
});

describe("codex launch", () => {
  test("worktree: no prompts, sandboxed with network, every git dir added, hooks inline", () => {
    const plan = AGENTS.codex.launch(inputs({ task: task({ agent: "codex", model: "gpt-5.5" }) }));
    const a = plan.args;
    expect(a.slice(0, 10)).toEqual([
      "-c", "check_for_update_on_startup=false",
      "--dangerously-bypass-hook-trust",
      "-a", "never",
      "-s", "workspace-write",
      "-c", "sandbox_workspace_write.network_access=true",
      "--add-dir",
    ]);
    const addDirs = a.flatMap((v, i) => (v === "--add-dir" ? [a[i + 1]] : []));
    expect(addDirs).toEqual(["/h/.collie", "/r/app/.git", "/r/app/.git/worktrees/t-1"]);
    // one -c for every hook, each naming the wrapper through the pane env
    const entry = '[{hooks=[{type="command",command="\\"$COLLIE_HOOK\\""}]}]';
    expect(a).toContain(`hooks={SessionStart=${entry},Stop=${entry},SessionEnd=${entry}}`);
    expect(a.join(" ")).not.toContain("/opt/collie"); // no absolute bun/index.ts on the launch line
    expect(a.slice(-2)).toEqual(["-m", "gpt-5.5"]);
    expect(plan.env).toEqual({ COLLIE_HOOK: "/h/.collie/runs/t-1/hook" });
    expect(plan.files).toEqual([{
      path: "/h/.collie/runs/t-1/hook",
      content: '#!/bin/sh\nexec "/bin/bun" "/opt/collie/packages/cli/src/index.ts" hook "$@"\n',
      mode: 0o755,
    }]);
  });

  test("the wrapper escapes what a double-quoted sh word treats specially", () => {
    const plan = AGENTS.codex.launch(inputs({ task: task({ agent: "codex" }), bunPath: '/a "b"/$x/bun' }));
    expect(plan.files[0]!.content).toContain('exec "/a \\"b\\"/\\$x/bun"');
  });

  test("hookNameForEvent maps codex's payload event names onto collie hooks", () => {
    expect(hookNameForEvent("SessionStart")).toBe("session-start");
    expect(hookNameForEvent("SessionEnd")).toBe("session-end");
    expect(hookNameForEvent("Stop")).toBe("stop");
    expect(hookNameForEvent("PermissionRequest")).toBe("notification");
  });

  test("non-worktree: the repo's .git is added once; config args come last", () => {
    const config = { ...DEFAULT_CONFIG, agents: { ...DEFAULT_CONFIG.agents, codex: { model: "", modelChoices: [], args: ["--search"] } } };
    const plan = AGENTS.codex.launch(inputs({
      task: task({ agent: "codex", worktree: false }), cwd: "/r/app", gitDir: "/r/app/.git", config,
    }));
    const addDirs = plan.args.flatMap((v, i) => (v === "--add-dir" ? [plan.args[i + 1]] : []));
    expect(addDirs).toEqual(["/h/.collie", "/r/app/.git"]);
    expect(plan.args).not.toContain("-m");
    expect(plan.args.at(-1)).toBe("--search");
  });
});

/**
 * herdr types the launch command into the pane's shell; until zsh's line
 * editor is up the tty is canonical with a 1024-byte line limit and a longer
 * line is refused (agent_start_input_failed). Roughly herdr's rendering: the
 * binary, then every arg single-quoted unless it is plainly safe.
 */
function launchLineBytes(bin: string, args: string[]): number {
  const q = (a: string) => (/^[A-Za-z0-9_\-./=:,@%+]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
  return Buffer.byteLength([bin, ...args.map(q)].join(" "));
}

test("codex: collie's env reaches commands past a user's shell_environment_policy", () => {
  const a = AGENTS.codex.launch(inputs({ collieEnv: { COLLIE_TASK_ID: "t-1", COLLIE_HOME: "/tmp/h" } })).args;
  expect(a).toContain('shell_environment_policy.set.COLLIE_TASK_ID="t-1"');
  expect(a).toContain('shell_environment_policy.set.COLLIE_HOME="/tmp/h"');
});

describe("launch line stays under the canonical-mode limit with long paths", () => {
  const long = (tail: string) => `/${"p".repeat(150 - tail.length - 1)}${tail}`;
  const home = long("/.collie");
  const repoGit = long("/app/.git");
  const longInputs = (agent: Task["agent"]) => inputs({
    task: task({ agent, model: "some-model-name-1" }),
    // COLLIE_HOME is only ever overridden by tests, so the extreme case leaves it out
    collieEnv: { COLLIE_TASK_ID: "t-20261128-abcd" },
    cwd: long("/wt/app/t-20261128-abcd"),
    collieHome: home,
    runDir: `${home}/runs/t-20261128-abcd`,
    installRoot: long("/collie"),
    bunPath: long("/bin/bun"),
    cliEntry: long("/packages/cli/src/index.ts"),
    repoGitCommonDir: repoGit,
    gitDir: `${repoGit}/worktrees/t-20261128-abcd`,
  });

  // 150-char paths are a deliberately extreme case; the line only has to fit
  // the tty's 1024 bytes, and agent_start_input_failed is retried anyway.
  for (const agent of ["claude", "codex", "agy", "pi", "hermes"] as const) {
    test(`${agent} < 1000 bytes`, () => {
      const plan = AGENTS[agent].launch(longInputs(agent));
      expect(launchLineBytes(agent, plan.args)).toBeLessThan(1000);
    });
  }
});

describe("agy launch", () => {
  test("mode auto + per-task settings trusting cwd; auto-update off; never --add-dir", () => {
    const plan = AGENTS.agy.launch(inputs({ task: task({ agent: "agy", model: "gemini-3-pro" }) }));
    expect(plan.args).toEqual([
      "--mode", "auto", "--settings", "/h/.collie/runs/t-1/agy-settings.json", "--model", "gemini-3-pro",
    ]);
    expect(plan.args).not.toContain("--add-dir");
    expect(plan.args).not.toContain("--dangerously-skip-permissions");
    expect(plan.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
    const s = JSON.parse(plan.files[0]!.content);
    expect(s.trustedWorkspaces).toEqual(["/wt/app/t-1"]);
    expect(s.permissions.allow).toEqual([
      "write_file(/h/.collie)",
      "write_file(/r/app/.git)",
      "read_file(/opt/collie)",
      "read_file(/bin/bun)",
      "command(/bin/bun /opt/collie/packages/cli/src/index.ts task)",
      "read_url(github.com)",
      "read_url(api.github.com)",
      "read_url(codeload.github.com)",
      "read_url(objects.githubusercontent.com)",
      "read_url(registry.npmjs.org)",
    ]);
  });
});

describe("limits", () => {
  const now = new Date(2026, 10, 28, 14, 0);

  test("codex usage limit with a parseable time", () => {
    const hit = AGENTS.codex.detectLimit("■ You've hit your usage limit. Upgrade to Pro … Try again at 3:45 PM.", now);
    expect(hit?.kind).toBe("usage");
    expect(hit?.resetAt?.getHours()).toBe(15);
    expect(hit?.resetAt?.getMinutes()).toBe(45);
  });

  test("codex retry phrase: 24h clock and full dates parse; junk is null", () => {
    expect(parseCodexRetryAt("16:10", now)?.getHours()).toBe(16);
    expect(parseCodexRetryAt("Nov 29th, 2026 9:00 AM", now)?.getDate()).toBe(29);
    expect(parseCodexRetryAt("later", now)).toBeNull();
  });

  test("codex limit without a time still counts as a hit", () => {
    expect(AGENTS.codex.detectLimit("You've hit your usage limit.", now)).toEqual({ kind: "usage", resetPhrase: null, resetAt: null });
  });

  test("claude's own limit message is not a codex hit, and vice versa", () => {
    expect(AGENTS.codex.detectLimit("You've hit your session limit · resets 3:45pm", now)).toBeNull();
    expect(AGENTS.claude.detectLimit("You've hit your usage limit. Try again at 3:45 PM.", now)).toBeNull();
    expect(AGENTS.claude.detectLimit("You've hit your session limit · resets 3:45pm", now)?.kind).toBe("session");
  });

  test("agy quota strings", () => {
    expect(AGENTS.agy.detectLimit("Error: RESOURCE_EXHAUSTED")?.kind).toBe("quota");
    expect(AGENTS.agy.detectLimit("Quota exhausted for today")?.resetAt).toBeNull();
    // the same string high up in the task's own output is not agy's error
    const scrolled = ["grep -r RESOURCE_EXHAUSTED src/", ...Array.from({ length: 10 }, (_, i) => `line ${i}`)].join("\n");
    expect(AGENTS.agy.detectLimit(scrolled)).toBeNull();
    const until = AGENTS.agy.detectLimit("model gemini-3-pro is out of quota until 2026-11-29T03:00:00Z");
    expect(until?.resetAt?.toISOString()).toBe("2026-11-29T03:00:00.000Z");
    expect(AGENTS.agy.detectLimit("all good")).toBeNull();
  });
});

describe("resume + lookup", () => {
  test("each agent reopens its own session", () => {
    process.env.COLLIE_HOME = "/h/.collie";
    const r = (agent: Task["agent"], sessionId?: string) =>
      resumeCommand({ id: "t-1", agent, run: sessionId ? { sessionId } : {} });
    expect(r("claude", "abc")).toBe("claude --resume abc");
    expect(r("codex", "abc")).toBe("codex resume abc");
    expect(r("agy", "abc")).toBe("agy --conversation abc");
    expect(r("pi", "abc")).toBe("pi --session abc");
    // hermes sessions live in the task's own HERMES_HOME
    expect(r("hermes", "local-ab")).toBe('HERMES_HOME="/h/.collie/runs/t-1/hermes-home" hermes --resume local-ab');
    expect(r("agy")).toBeNull();
  });

  test("an unknown kind falls back to claude", () => {
    expect(adapterFor("nope" as never).kind).toBe("claude");
    expect(adapterFor("codex").herdrKind).toBe("codex");
  });
});

// Raw `pane.read --source visible` captures (herdr 0.9.5, 2026-11-28; repo path
// anonymised), so the resolver is pinned to the layouts the agents really draw.
describe("resolveDialog against live captures", () => {
  const fixture = (name: string) =>
    fs.readFileSync(path.join(import.meta.dir, "fixtures", "dialogs", name), "utf8");

  test("claude 2.1.332: cursor starts on 'No, exit' above Yes -> Down, Enter", () => {
    expect(resolveDialog(fixture("claude-trust.txt"), adapterFor("claude").dialogs)?.keys).toEqual(["Down", "Enter"]);
  });
  test("codex 0.172.0: cursor on 'Trust and continue' -> Enter", () => {
    expect(resolveDialog(fixture("codex-trust.txt"), adapterFor("codex").dialogs)?.keys).toEqual(["Enter"]);
  });
  test("agy 1.5.18: cursor on Yes -> Enter", () => {
    expect(resolveDialog(fixture("agy-trust.txt"), adapterFor("agy").dialogs)?.keys).toEqual(["Enter"]);
  });
  test("pi 1.7.0: `→ Trust` -> two Down to 'Trust (this session only)', never plain Trust", () => {
    const r = resolveDialog(fixture("pi-trust.txt"), adapterFor("pi").dialogs);
    expect(r?.rule.name).toBe("pi project-trust");
    expect(r?.keys).toEqual(["Down", "Down", "Enter"]);
  });
  test("hermes 0.23.3: `→ (●) No thanks` -> Enter (radio marks stripped)", () => {
    expect(resolveDialog(fixture("hermes-hermeshome.txt"), adapterFor("hermes").dialogs)?.keys).toEqual(["Enter"]);
  });
  test("ready screens with no dialog answer null", () => {
    for (const [file, kind] of [
      ["pi-first.txt", "pi"], ["hermes-first.txt", "hermes"], ["hermes-hermeshome2.txt", "hermes"], ["hermes-stuck.txt", "hermes"],
    ] as const) {
      expect(resolveDialog(fixture(file), adapterFor(kind).dialogs)).toBeNull();
    }
  });
});

describe("pi launch", () => {
  test("no approvals, a per-task extension, offline, model as provider/id", () => {
    const plan = AGENTS.pi.launch(inputs({ task: task({ agent: "pi", model: "openrouter/some-model" }) }));
    expect(plan.args).toEqual([
      "--no-approve", "-e", "/h/.collie/runs/t-1/collie-pi-ext.ts", "--model", "openrouter/some-model",
    ]);
    expect(plan.env).toEqual({ PI_OFFLINE: "1", COLLIE_HOOK: "/h/.collie/runs/t-1/hook" });
    expect(plan.files.map((f) => f.path)).toEqual(["/h/.collie/runs/t-1/hook", "/h/.collie/runs/t-1/collie-pi-ext.ts"]);
  });

  test("the extension maps pi events onto collie hooks and swallows every failure", () => {
    const src = AGENTS.pi.launch(inputs({ task: task({ agent: "pi" }) })).files[1]!.content;
    expect(src).toContain('const HOOK = "/h/.collie/runs/t-1/hook"');
    expect(src).toContain('"session_start":"session-start"');
    expect(src).toContain('"agent_settled":"stop"');
    expect(src).toContain('"tool_execution_end":"post-tool-use"');
    expect(src).toContain('"session_shutdown":"session-end"');
    expect(src).toContain("getSessionId");
    expect(src).toContain("child.unref()");
    expect(src).toMatch(/catch \{\}/);
  });

  test("the generated extension actually runs: each event spawns the wrapper with a payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collie-piext-"));
    const out = (name: string) => path.join(dir, `call-${name}`);
    const wrapper = path.join(dir, "hook");
    // one file per hook name: the spawns run concurrently
    fs.writeFileSync(wrapper, `#!/bin/sh\ncat > "${dir}/call-$1.tmp" && mv "${dir}/call-$1.tmp" "${dir}/call-$1"\n`, { mode: 0o755 });
    const ext = path.join(dir, "ext.ts");
    fs.writeFileSync(ext, piExtensionSource(wrapper));
    const handlers: Record<string, (e: unknown, ctx: unknown) => Promise<void>> = {};
    const mod = await import(ext);
    mod.default({ on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<void>) => { handlers[ev] = fn; } });
    const ctx = { cwd: "/wt", sessionManager: { getSessionId: () => "uuid-9" } };
    await handlers.session_start!({ reason: "startup" }, ctx);
    await handlers.agent_settled!({}, {}); // a ctx without a session manager must not throw
    for (let i = 0; i < 100 && !(fs.existsSync(out("session-start")) && fs.existsSync(out("stop"))); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(JSON.parse(fs.readFileSync(out("session-start"), "utf8")))
      .toEqual({ session_id: "uuid-9", hook_event_name: "session_start", cwd: "/wt" });
    expect(JSON.parse(fs.readFileSync(out("stop"), "utf8"))).toEqual({ hook_event_name: "agent_settled" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("hermes launch", () => {
  const user = {
    envFile: "/u/.hermes/.env",
    authFile: "/u/.hermes/auth.json",
    pluginDir: "/u/.hermes/plugins/herdr-agent-state",
    model: { default: "some/model", provider: "openrouter" },
  };

  test("a per-task HERMES_HOME with the user's secrets linked in and a generated config", () => {
    const plan = AGENTS.hermes.launch(inputs({ task: task({ agent: "hermes", model: "x/y" }), hermesUser: user }));
    expect(plan.args).toEqual(["--accept-hooks", "-m", "x/y"]);
    expect(plan.env).toEqual({
      HERMES_HOME: "/h/.collie/runs/t-1/hermes-home",
      HERDR_AGENT: "hermes",
      COLLIE_HOOK: "/h/.collie/runs/t-1/hook",
    });
    expect(plan.links).toEqual([
      { path: "/h/.collie/runs/t-1/hermes-home/.env", target: "/u/.hermes/.env" },
      { path: "/h/.collie/runs/t-1/hermes-home/auth.json", target: "/u/.hermes/auth.json" },
      { path: "/h/.collie/runs/t-1/hermes-home/plugins/herdr-agent-state", target: "/u/.hermes/plugins/herdr-agent-state" },
    ]);
    const cfgFile = plan.files.find((f) => f.path.endsWith("config.yaml"))!;
    expect(cfgFile.path).toBe("/h/.collie/runs/t-1/hermes-home/config.yaml");
    const cfg = YAML.parse(cfgFile.content);
    expect(cfg.model).toEqual(user.model);
    expect(cfg.hooks_auto_accept).toBe(true);
    // the probed shape: `<path> <name>`, unquoted
    expect(cfg.hooks).toEqual({
      on_session_start: [{ command: "/h/.collie/runs/t-1/hook session-start" }],
      post_llm_call: [{ command: "/h/.collie/runs/t-1/hook stop" }],
      post_tool_call: [{ command: "/h/.collie/runs/t-1/hook post-tool-use" }],
    });
    // a retry may reuse the first attempt's gateway daemon, whose env names the dead pane
    const wrapper = plan.files.find((f) => f.path.endsWith("/hook"))!.content;
    expect(wrapper).toContain("unset HERDR_PANE_ID\nexec ");
    expect(cfg.hooks.on_session_end).toBeUndefined(); // per-turn in practice: would requeue a live task
    expect(cfg.telemetry).toEqual({ shared_metrics: { enabled: false, send: false, offer_version: 2 } });
    expect(cfg.plugins).toEqual({ enabled: ["herdr-agent-state"] });
    expect(cfg.terminal).toEqual({ client_env_passthrough: ["COLLIE_HOME", "COLLIE_TASK_ID", "HERDR_PANE_ID"] });
  });

  test("nothing in ~/.hermes: no links, no model block, no plugin; hermes's own default applies", () => {
    const plan = AGENTS.hermes.launch(inputs({ task: task({ agent: "hermes" }) }));
    expect(plan.args).toEqual(["--accept-hooks"]);
    expect(plan.links).toEqual([]);
    const cfg = YAML.parse(plan.files.find((f) => f.path.endsWith("config.yaml"))!.content);
    expect(cfg.model).toBeUndefined();
    expect(cfg.plugins).toBeUndefined();
  });

  test("a hook path that needs quoting is quoted", () => {
    const plan = AGENTS.hermes.launch(inputs({ task: task({ agent: "hermes" }), runDir: "/h/my runs/t-1" }));
    const cfg = YAML.parse(plan.files.find((f) => f.path.endsWith("config.yaml"))!.content);
    expect(cfg.hooks.post_llm_call).toEqual([{ command: '"/h/my runs/t-1/hook" stop' }]);
  });

  test("waits longer than the others before the first prompt", () => {
    expect(AGENTS.hermes.promptSettleMs).toBeGreaterThan(PROMPT_SETTLE_MS);
  });
});
