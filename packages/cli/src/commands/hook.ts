import * as fs from "node:fs";
import * as path from "node:path";
import { HerdrClient, getTask, hookNameForEvent, logsDir, transition, updateTask } from "@collie/core";

/**
 * Agent hook entrypoints — claude's settings hooks (`collie hook <name>`) and
 * codex's inline `-c hooks=…`, which call runs/<id>/hook with no name, so the
 * name comes from the payload's `hook_event_name` (agy takes none; see
 * agents.ts). Both send a snake_case JSON payload with `session_id`, which is
 * all that is read from it besides claude's Notification `message`.
 * Contract: NEVER block or fail the session —
 * always exit 0, keep total work well under 200ms, swallow and log errors.
 * Task identity comes from COLLIE_TASK_ID (set by the dispatcher's
 * agent.start env); pane identity from HERDR_PANE_ID (set by Herdr).
 */

function hlog(msg: string): void {
  try {
    fs.mkdirSync(logsDir(), { recursive: true });
    fs.appendFileSync(path.join(logsDir(), "hooks.log"), `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // logging is best-effort
  }
}

async function readStdinJson(timeoutMs = 500): Promise<Record<string, unknown>> {
  try {
    const text = await Promise.race([
      new Response(process.stdin as unknown as ReadableStream).text(),
      new Promise<string>((r) => setTimeout(() => r(""), timeoutMs)),
    ]);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function runHookCommand(argv: string[]): Promise<number> {
  const taskId = process.env.COLLIE_TASK_ID;
  if (!taskId) return 0; // not one of our sessions — stay silent
  let name = argv[0];
  try {
    const payload = await readStdinJson();
    // codex's hooks call the per-task wrapper with no name (launch-line bytes);
    // the event is in the payload
    if (!name && typeof payload.hook_event_name === "string") name = hookNameForEvent(payload.hook_event_name);
    if (!name) return 0;
    const task = getTask(taskId);
    if (!task) {
      hlog(`${name}: unknown task ${taskId}`);
      return 0;
    }
    const now = new Date().toISOString();
    switch (name) {
      case "session-start": {
        const paneId = process.env.HERDR_PANE_ID;
        updateTask(taskId, (t) => {
          t.run = {
            ...t.run,
            sessionId: (payload.session_id as string) ?? t.run?.sessionId,
            paneId: paneId ?? t.run?.paneId,
            lastHeartbeatAt: now,
          };
        });
        hlog(`session-start: ${taskId} pane=${paneId} session=${payload.session_id}`);
        break;
      }
      case "stop": {
        updateTask(taskId, (t) => {
          t.run = { ...t.run, lastHeartbeatAt: now, idleSince: now };
        });
        // A stop while blocked means the human answered the prompt in the pane;
        // the recorded question is stale, so clear it (explicit undefined in a
        // transition patch deletes the run key).
        if (task.status === "blocked") {
          transition(taskId, "running", { question: undefined, questionScrapedAt: undefined }, { source: "hook-stop" });
        }
        break;
      }
      case "notification": {
        if (task.status === "running") {
          // The message is the only in-hook evidence of WHY the session stopped;
          // the task list reads it. Capped so a runaway payload can't
          // bloat the task file.
          const msg = String((payload as { message?: unknown }).message ?? "").slice(0, 300);
          transition(taskId, "blocked", { question: msg || undefined }, { source: "hook-notification" });
          hlog(`notification: ${taskId} -> blocked${msg ? ` (${msg})` : ""}`);
          // surface it: unattended tasks waiting on permission need a human
          const socketPath = process.env.HERDR_SOCKET_PATH;
          if (socketPath) {
            try {
              await new HerdrClient(socketPath).request(
                "notification.show",
                {
                  title: "collie",
                  body: msg ? `${taskId}: ${msg.slice(0, 120)}` : `${taskId} is waiting for input/permission`,
                  sound: "request",
                },
                { timeoutMs: 2000 },
              );
            } catch {
              // best-effort
            }
          }
        }
        break;
      }
      case "post-tool-use": {
        // throttled heartbeat: at most one lock-cycle per minute
        const last = Date.parse(task.run?.lastHeartbeatAt ?? "") || 0;
        if (Date.now() - last > 60_000) {
          updateTask(taskId, (t) => {
            t.run = { ...t.run, lastHeartbeatAt: now };
            delete t.run.idleSince;
          });
        }
        break;
      }
      case "session-end": {
        if (task.status === "running" || task.status === "blocked") {
          const attempts = task.attempts + 1;
          updateTask(taskId, (t) => {
            t.attempts = attempts;
          });
          const to = attempts < task.maxAttempts ? "queued" : "failed";
          transition(
            taskId,
            to,
            // clear pane identity so a requeued task is dispatchable again
            { failureReason: "session_ended", paneId: undefined, tabId: undefined, sessionId: undefined },
            { source: "hook-session-end" },
          );
          hlog(`session-end: ${taskId} -> ${to}`);
        }
        break;
      }
      default:
        hlog(`unknown hook: ${name}`);
    }
  } catch (err) {
    hlog(`${name}: error ${(err as Error).message}`);
  }
  return 0;
}
