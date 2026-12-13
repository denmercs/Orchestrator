import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCK_CAUSES, PLAIN_CAUSE } from "../shared/block-cause";
import { causeOf } from "./block-cause";
import type { StuckSignal } from "../shared/stuck";

test("the 16 causes are all named, each with plain words", () => {
  // Arrange, Act
  const sorted = [...BLOCK_CAUSES].sort();

  // Assert
  assert.deepEqual(sorted, [
    "bad-output", "ceremony", "ci", "context-full", "cost-ceiling", "guardrail", "idle", "paused",
    "permission", "pr-conflict", "provider-error", "same-test-failing", "second-review", "session-died",
    "usage-limit", "verify",
  ]);
  for (const cause of BLOCK_CAUSES) assert.ok(PLAIN_CAUSE[cause].length > 0, cause);
});

test("each stuck signal maps to its cause", () => {
  // Arrange
  const expected: Record<StuckSignal, string> = {
    "fail-tests": "same-test-failing", "mid-fail": "same-test-failing",
    idle: "idle", "mid-idle": "idle", "long-run": "idle", ceremony: "ceremony",
  };
  // Act, Assert
  for (const [signal, cause] of Object.entries(expected)) assert.equal(causeOf({ signal: signal as StuckSignal }), cause, signal);
});

test("a failed turn's error is classified through classifyFailure, and a full context wins", () => {
  // Act, Assert
  assert.equal(causeOf({ error: "API Error: 529 overloaded" }), "provider-error");
  assert.equal(causeOf({ error: "Claude AI usage limit reached|1760000000" }), "usage-limit");
  assert.equal(causeOf({ error: "something odd happened" }), "session-died");
  assert.equal(causeOf({ error: new Error("Prompt is too long") }), "context-full");
  assert.equal(causeOf({ error: "context window exceeded; 429" }), "context-full");
  assert.equal(causeOf({ session: { status: "error", lastError: "socket hang up" } }), "provider-error");
  assert.equal(causeOf({ session: { status: "closed", lastError: null } }), "session-died");
});

test("a conflicting PR and the gates map to themselves", () => {
  // Act, Assert
  assert.equal(causeOf({ pr: { conflicting: true } }), "pr-conflict");
  for (const gate of ["verify", "second-review", "ci", "permission", "paused", "guardrail", "cost-ceiling"] as const) {
    assert.equal(causeOf({ gate }), gate);
  }
});
