#!/usr/bin/env bun
import { runTaskCommand } from "./commands/task.ts";
import { runDoneCommand } from "./commands/done.ts";
import { runGcCommand } from "./commands/gc.ts";
import { runDoctor } from "./commands/doctor.ts";
import { runHookCommand } from "./commands/hook.ts";
import { runDispatcherCommand } from "./commands/dispatcher.ts";
import { runLinearCommand } from "./commands/linear.ts";
import { runUpdateCommand } from "./commands/update.ts";

/**
 * React picks its build from NODE_ENV when it is first imported, and unset
 * means development — whose reconciler records a performance.measure() per
 * component render for the DevTools track and never clears them (a TUI left
 * open for days grew past 6GiB). Setting it this late only works because JSX
 * is the classic runtime — the per-file `@jsxRuntime classic` pragma, since
 * the tsconfig's `"jsx": "react"` only applies when bun starts in the repo.
 * Bun fixes the automatic runtime's jsx/jsxDEV choice at process start, and
 * the production jsx-dev-runtime exports no jsxDEV. An explicit NODE_ENV
 * still wins.
 */
function useProductionReact(): void {
  process.env.NODE_ENV ??= "production";
}

const USAGE = `collie — task queue for coding-agent sessions on Herdr

Usage:
  collie task add --repo <path> --title <t> [--size S|M|L] [--priority N]
                     [--agent claude|codex|agy|pi|hermes] [--model <name>]
                     [--no-worktree] [--permission-mode <m>]   (claude only)
                     [--prompt <text>]           (omit --prompt to open $EDITOR)
                     [--now]                     (start now, past schedule/quota gates)
  collie task list [--status s1,s2] [--json]
  collie task show <id>
  collie task queue|retry|cancel|done <id>
  collie task complete <id> --summary "<text>"
  collie task fail <id> --reason "<text>" [--retryable]
  collie done [<id>] [--close]   # review -> done; id defaults to the task
                            # owning $COLLIE_TASK_ID or the focused herdr pane.
                            # --close also removes the worktree / closes the pane
  collie gc [--dry-run] [--force]
                            # drop finished tasks' worktrees and merged branches;
                            # --force also deletes untracked files in a worktree
  collie dispatcher run [--once] [--verbose] | status
  collie dispatcher install | restart | uninstall     (launchd)
  collie linear sync [--dry-run] | status
                            # collect Linear issues carrying the marker label
  collie update [--check] [--now]
                            # fast-forward this checkout to the latest release
                            # tag; --check only asks origin whether one exists
  collie new [--popup]      # the capture form alone, for a herdr popup keybinding
  collie tui
  collie doctor
`;

async function main(argv: string[]): Promise<number> {
  const [group, ...rest] = argv;
  switch (group) {
    case "task":
      return runTaskCommand(rest);
    case "done":
      return runDoneCommand(rest);
    case "gc":
      return runGcCommand(rest);
    case "doctor":
      return runDoctor();
    case "dispatcher":
      return runDispatcherCommand(rest);
    case "linear":
      return runLinearCommand(rest);
    case "update":
      return runUpdateCommand(rest);
    case "hook":
      return runHookCommand(rest);
    case "new": {
      // Lazy, and from the subpath: the capture form must not drag the task
      // view and its evidence caches into a popup.
      useProductionReact();
      const { runNewTask } = await import("@collie/tui/new");
      return runNewTask({ popup: rest.includes("--popup") });
    }
    case "tui": {
      // Lazy import keeps ink/react out of dispatcher and hook processes.
      useProductionReact();
      const { runTui } = await import("@collie/tui");
      runTui();
      return new Promise<number>(() => {}); // ink owns the process from here
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      console.error(`collie: unknown command "${group}"\n`);
      console.log(USAGE);
      return 2;
  }
}

process.exit(await main(process.argv.slice(2)));
