import * as fs from "node:fs";
import { quotaStatePath } from "../paths.ts";
import type { AgentKind, QuotaState } from "../types.ts";

export function readQuotaState(): QuotaState {
  try {
    return JSON.parse(fs.readFileSync(quotaStatePath(), "utf8")) as QuotaState;
  } catch {
    return {};
  }
}

export function writeQuotaState(patch: Partial<QuotaState>): QuotaState {
  const next = { ...readQuotaState(), ...patch };
  fs.writeFileSync(quotaStatePath(), JSON.stringify(next, null, 2));
  return next;
}

/** Active hard-stop from a scraped limit hit, if any. */
export function blockedUntil(state = readQuotaState()): Date | null {
  if (!state.blockedUntil) return null;
  const t = new Date(state.blockedUntil);
  return t.getTime() > Date.now() ? t : null;
}

/**
 * Active hard stop for one agent's provider. claude's is Anthropic's
 * `blockedUntil`; the others live in `agentBlockedUntil`, read leniently — a
 * hand-edited or older quota.json without it (or with junk in it) means none.
 */
export function agentBlockedUntil(kind: AgentKind, state = readQuotaState()): Date | null {
  if (kind === "claude") return blockedUntil(state);
  const map = state.agentBlockedUntil as unknown;
  if (!map || typeof map !== "object") return null;
  const v = (map as Record<string, unknown>)[kind];
  if (typeof v !== "string") return null;
  const t = new Date(v);
  return t.getTime() > Date.now() ? t : null;
}

/** Record a non-claude limit hit. Merges, so codex's block never erases agy's. */
export function writeAgentBlock(kind: Exclude<AgentKind, "claude">, until: Date): QuotaState {
  const prev = readQuotaState().agentBlockedUntil as unknown;
  const map = prev && typeof prev === "object" ? (prev as Record<string, string>) : {};
  return writeQuotaState({ agentBlockedUntil: { ...map, [kind]: until.toISOString() } });
}
