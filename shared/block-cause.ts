// Why a story is blocked, named once by one classifier. `block_kind` says what Retry redoes; this says what went wrong.
export const BLOCK_CAUSES = [
  "session-died", "provider-error", "usage-limit", "context-full", "same-test-failing", "idle", "ceremony", "bad-output",
  "pr-conflict", "cost-ceiling", "second-review", "guardrail", "verify", "ci", "permission", "paused",
] as const;
export type BlockCause = (typeof BLOCK_CAUSES)[number];

// The causes that are the loop's doing, not the story's: their attempts count as loop overhead (SC-6).
export const LOOP_CAUSES: readonly BlockCause[] = ["session-died", "provider-error", "context-full", "idle", "ceremony"];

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
  "cost-ceiling": "it reached 3× its cost cap",
  "second-review": "the second review stopped it",
  guardrail: "the repo setup stops it",
  verify: "Verify could not pass",
  ci: "the PR's CI or merge failed",
  permission: "it is waiting on a permission",
  paused: "it was paused by a person",
};

