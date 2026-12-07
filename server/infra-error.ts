import { usageLimitResumeAt } from "./usage-limit";

// What a failed turn's error says about the failure. `infra` is the provider or the network dropping the turn (a closed
// stream, a 429/5xx, an overloaded or exhausted model): the work is fine and the same turn would likely pass again.
// `limit` is the plan limit, which `usage-limit.ts` waits out. `real` is anything else, and counts as the seat failing.
export type FailureKind = "infra" | "limit" | "real";

const INFRA = [
  /stream closed/i,
  /\bCANCEL\b/,
  /\bECONNRESET\b|\bECONNREFUSED\b|\bETIMEDOUT\b|\bEPIPE\b/,
  /socket hang up/i,
  /fetch failed/i,
  /\b(?:429|500|502|503|504|529)\b/,
  /overloaded/i,
  /resource[_ ]exhausted/i,
  /rate[- ]limit(?:ed)?/i,
  /timed out/i,
];

export function classifyFailure(text: string | null | undefined): FailureKind {
  const message = (text ?? "").trim();
  if (!message) return "real";
  // A rate limit is transient even when it says "limit reached"; the plan limit names the usage limit.
  if (!/rate[- ]limit|\b429\b/i.test(message) && usageLimitResumeAt(message, new Date(0))) return "limit";
  return INFRA.some((pattern) => pattern.test(message)) ? "infra" : "real";
}

// The error, short enough for one state.md field: its first line, at most 160 characters.
export function shortError(text: string | null | undefined): string {
  const line = (text ?? "").trim().split(/\r?\n/)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}
