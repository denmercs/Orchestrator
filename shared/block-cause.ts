import { classifyFailure } from "../server/infra-error";
import type { StuckSignal } from "./stuck";

// Why a story is blocked, named once by one classifier. `block_kind` says what Retry redoes; this says what went wrong.
export const BLOCK_CAUSES = [
  "session-died", "provider-error", "usage-limit", "context-full", "same-test-failing", "idle", "ceremony", "bad-output",
  "pr-conflict", "cost-ceiling", "second-review", "guardrail", "verify", "ci", "permission", "paused",
] as const;
export type BlockCause = (typeof BLOCK_CAUSES)[number];

// What the person would call each cause, for the card and the Manager push line.
export const PLAIN_CAUSE: Record<BlockCause, string> = {
  "session-died": "the session died",
  "provider-error": "the provider dropped the turn",
  "usage-limit": "the plan's usage limit was hit",
  "context-full": "the session's context filled up",
  "same-test-failing": "the same tests keep failing",
  idle: "it stopped making edits",
  ceremony: "it only edited .harness files",
  "bad-output": "the agent's output was unusable",
  "pr-conflict": "the PR conflicts with its base",
  "cost-ceiling": "it hit its cost cap",
  "second-review": "the second review stopped it",
  guardrail: "the repo setup stops it",
  verify: "Verify could not pass",
  ci: "the PR's CI or merge failed",
  permission: "it is waiting on a permission",
  paused: "it was paused by a person",
};

const SIGNAL_CAUSE: Record<StuckSignal, BlockCause> = {
  "fail-tests": "same-test-failing", "mid-fail": "same-test-failing",
  idle: "idle", "mid-idle": "idle", "long-run": "idle", ceremony: "ceremony",
};

const CONTEXT_FULL = /context (?:window|length|limit)|prompt is too long|maximum context|too many tokens/i;

export type CauseInput =
  | { signal: StuckSignal }
  | { error: unknown }
  | { session: { status?: string | null; lastError?: string | null } }
  | { pr: { mergeable?: string | null } }
  | { gate: BlockCause };

function fromText(text: string): BlockCause {
  if (CONTEXT_FULL.test(text)) return "context-full";
  const kind = classifyFailure(text);
  return kind === "infra" ? "provider-error" : kind === "limit" ? "usage-limit" : "session-died";
}

// One cause from what the caller knows: a stuck signal, a failed turn's error, a dead session, a PR or a gate.
export function causeOf(input: CauseInput): BlockCause {
  if ("signal" in input) return SIGNAL_CAUSE[input.signal];
  if ("gate" in input) return input.gate;
  if ("pr" in input) return input.pr.mergeable === "CONFLICTING" ? "pr-conflict" : "ci";
  if ("session" in input) return fromText(input.session.lastError ?? "");
  return fromText(input.error instanceof Error ? input.error.message : String(input.error ?? ""));
}
