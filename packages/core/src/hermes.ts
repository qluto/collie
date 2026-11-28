import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as YAML from "yaml";
import type { HermesUserState } from "./agents.ts";

/**
 * What a hermes task's private HERMES_HOME borrows from the user's own
 * ~/.hermes: the secrets (.env, auth.json) as symlinks, the herdr plugin, and
 * the `model:` block, which carries the provider and base_url that `-m` alone
 * cannot. Read-only; anything missing or unreadable is simply absent.
 */
export function readHermesUserState(home = process.env.HOME || os.homedir()): HermesUserState {
  const dir = path.join(home, ".hermes");
  const exists = (p: string) => (fs.existsSync(p) ? p : null);
  let model: unknown;
  try {
    const cfg = YAML.parse(fs.readFileSync(path.join(dir, "config.yaml"), "utf8")) as Record<string, unknown> | null;
    model = cfg?.model ?? undefined;
  } catch {
    // no config, or not YAML: hermes's own default applies
  }
  return {
    envFile: exists(path.join(dir, ".env")),
    authFile: exists(path.join(dir, "auth.json")),
    pluginDir: exists(path.join(dir, "plugins", "herdr-agent-state")),
    model,
  };
}
