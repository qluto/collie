import * as fs from "node:fs";
import * as path from "node:path";
import { runsDir } from "@collie/core";
import type { Task } from "@collie/core";

/** Absolute path of the cli entry point that hooks and the completion protocol call. */
export function cliEntry(): string {
  return path.resolve(import.meta.dir, "..", "index.ts");
}

/** Absolute "bun <cli-entry>" invocation used in prompts and hook settings. */
export function absBin(): string {
  return `${process.execPath} ${cliEntry()}`;
}

export function promptPath(taskId: string): string {
  return path.join(runsDir(taskId), "prompt.md");
}

/**
 * The prompt file every agent is pointed at. Its completion footer is shared:
 * `collie task complete` is how a run ends whichever agent did the work.
 * Agent-specific files (claude's hook settings, agy's sandbox grants) come from
 * the adapter's launch plan instead.
 */
export function writeRunArtifacts(task: Task): void {
  fs.mkdirSync(runsDir(task.id), { recursive: true });

  const footer = `

---
## Completion protocol (mandatory)
When the task above is fully complete and verified, run exactly:

    ${absBin()} task complete ${task.id} --summary "<one line: what was done + how it was verified>"

If you determine the task cannot be completed, run:

    ${absBin()} task fail ${task.id} --reason "<one line>" --retryable

Do this as your final action. Do not ask whether to run it.
`;
  fs.writeFileSync(promptPath(task.id), task.prompt + footer);
}

/** The one-line pointer injected into the interactive agent session. */
export function pointerPrompt(taskId: string): string {
  return `Read the file ${promptPath(taskId)} and carry out the task it specifies. Follow its completion-reporting instructions exactly.`;
}
