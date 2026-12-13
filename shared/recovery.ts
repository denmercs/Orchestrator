// What to do about a blocked cause: retry it (how), wait out a limit, advise, or escalate. Pure policy, no I/O.
import { BLOCK_CAUSES, type BlockCause } from "./block-cause";

export type RetryHow = "nudge" | "restart" | "restart-after-backoff" | "fresh-compact" | "merge-main";

export type Recovery =
  | { action: "retry"; how: RetryHow; delaySec?: number }
  | { action: "wait"; until?: string }
  | { action: "advise"; atCap?: true }
  | { action: "escalate"; atCap?: true };

// Attempts already made per cause, before this one.
export type Tally = Partial<Record<BlockCause, number>>;

const RETRY: Partial<Record<BlockCause, RetryHow>> = {
  "session-died": "restart",
  "provider-error": "restart-after-backoff",
  "context-full": "fresh-compact",
  idle: "nudge",
  ceremony: "nudge",
  "bad-output": "nudge",
  "same-test-failing": "nudge",
  "pr-conflict": "merge-main",
};

// Seconds to wait before attempt 1, 2, ... of a provider error.
const BACKOFF_SEC = [60, 300];

export function nextRecovery(cause: BlockCause, tally: Tally, opts: { cap: number; until?: string; advised?: boolean }): Recovery {
  if (cause === "usage-limit") return { action: "wait", until: opts.until };
  const how = RETRY[cause];
  if (!how) return { action: "escalate" };
  const count = tally[cause] ?? 0;
  // After the advisor has run, same-test-failing gets one more nudge, then escalates instead of advising again.
  const advised = cause === "same-test-failing" && opts.advised === true;
  const threshold = advised ? Math.min(opts.cap, 1) : opts.cap;
  if (count >= threshold) return { action: cause === "same-test-failing" && !advised ? "advise" : "escalate", atCap: true };
  if (how === "restart-after-backoff") return { action: "retry", how, delaySec: BACKOFF_SEC[Math.min(count, BACKOFF_SEC.length - 1)] };
  return { action: "retry", how };
}

// cause_tally frontmatter: "same-test-failing:2,idle:1". Unknown causes and bad counts are dropped.
export function parseTally(raw: string | null | undefined): Tally {
  const tally: Tally = {};
  for (const part of (raw ?? "").split(",")) {
    const [name, num, ...rest] = part.trim().split(":");
    const cause = (BLOCK_CAUSES as readonly string[]).includes(name) ? (name as BlockCause) : null;
    if (!cause || rest.length || num === undefined || !/^\d+$/.test(num)) continue;
    tally[cause] = Number(num);
  }
  return tally;
}

// Stable order (the BLOCK_CAUSES order); zero counts are left out; empty is null.
export function formatTally(tally: Tally): string | null {
  const parts = BLOCK_CAUSES.filter((c) => (tally[c] ?? 0) > 0).map((c) => `${c}:${tally[c]}`);
  return parts.length ? parts.join(",") : null;
}

export function bump(tally: Tally, cause: BlockCause): Tally {
  return { ...tally, [cause]: (tally[cause] ?? 0) + 1 };
}

export function clearCauses(tally: Tally, causes: readonly BlockCause[]): Tally {
  const next = { ...tally };
  for (const c of causes) delete next[c];
  return next;
}
