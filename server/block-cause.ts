import { classifyFailure } from "./infra-error";
import type { BlockCause } from "../shared/block-cause";
import type { StuckSignal } from "../shared/stuck";

// Names a block's cause from what the caller knows. Lives on the server because it reads the server's failure
// classifier; the cause names and their plain words stay in shared/block-cause.ts for the board.
const SIGNAL_CAUSE: Record<StuckSignal, BlockCause> = {
  "fail-tests": "same-test-failing", "mid-fail": "same-test-failing",
  idle: "idle", "mid-idle": "idle", "long-run": "idle", ceremony: "ceremony",
};

const CONTEXT_FULL = /context (?:window|length|limit)|prompt is too long|maximum context|too many tokens/i;

export type CauseInput =
  | { signal: StuckSignal }
  | { error: unknown }
  | { session: { status?: string | null; lastError?: string | null } }
  | { pr: { conflicting?: boolean } }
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
  if ("pr" in input) return input.pr.conflicting ? "pr-conflict" : "ci";
  if ("session" in input) return fromText(input.session.lastError ?? "");
  return fromText(input.error instanceof Error ? input.error.message : String(input.error ?? ""));
}
