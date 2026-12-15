import assert from "node:assert/strict";
import { test } from "node:test";
import { ciAction, secondReviewHold } from "./ci-watch";
import type { PrStatus } from "./pr-checks";
import type { VerifyGate } from "../shared/verify";

const pr = (state: PrStatus["state"], headSha = "abc"): PrStatus => ({
  state,
  number: 45,
  url: "https://pr/45",
  headSha,
  failing: state === "failing" ? [{ name: "CI / test", url: "https://gh/actions/runs/9/job/1", runId: "9" }] : [],
});
const fresh = { fixedSha: null, attempts: 0 };

test("ciAction records merged and closed PRs", () => {
  assert.deepEqual(ciAction(pr("merged"), fresh, 3), { kind: "merged" });
  assert.deepEqual(ciAction(pr("closed"), fresh, 3), { kind: "closed" });
});

test("ciAction waits on pending, green and no-checks, naming the CI state", () => {
  assert.deepEqual(ciAction(pr("pending"), fresh, 3), { kind: "wait", ci: "pending" });
  assert.deepEqual(ciAction(pr("green"), fresh, 3), { kind: "wait", ci: "green" });
  assert.deepEqual(ciAction(pr("no-checks"), fresh, 3), { kind: "wait", ci: "none" });
});

test("ciAction starts a fix for a failing head it has not tried, counting the attempt", () => {
  assert.deepEqual(ciAction(pr("failing", "abc"), fresh, 3), { kind: "fix", ci: "failing", attempt: 1, headSha: "abc" });
  assert.deepEqual(ciAction(pr("failing", "def"), { fixedSha: "abc", attempts: 1 }, 3), {
    kind: "fix",
    ci: "failing",
    attempt: 2,
    headSha: "def",
  });
});

test("ciAction waits while the fix for this head is still in flight", () => {
  assert.deepEqual(ciAction(pr("failing", "abc"), { fixedSha: "abc", attempts: 1 }, 3), { kind: "wait", ci: "failing" });
});

test("ciAction gives up once a new failure arrives after maxFixes attempts", () => {
  assert.deepEqual(ciAction(pr("failing", "ghi"), { fixedSha: "def", attempts: 3 }, 3), {
    kind: "give-up",
    ci: "failing",
    reason: "CI still failing after 3 fix attempts: CI / test",
  });
});

test("ciAction with maxFixes 0 skips Fix CI once per failing head and then waits", () => {
  assert.deepEqual(ciAction(pr("failing", "abc"), fresh, 0), {
    kind: "skip",
    ci: "failing",
    headSha: "abc",
    reason: "Fix CI is off (maxFixes 0); failing: CI / test",
  });
  assert.deepEqual(ciAction(pr("failing", "abc"), { fixedSha: "abc", attempts: 0 }, 0), { kind: "wait", ci: "failing" });
  assert.deepEqual(ciAction(pr("merged"), { fixedSha: "abc", attempts: 0 }, 0), { kind: "merged" });
});

test("ciAction merges a green head when the repo turns autoMerge on", () => {
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true), { kind: "merge", ci: "green", headSha: "abc" });
  assert.deepEqual(ciAction(pr("green"), fresh, 3, false), { kind: "wait", ci: "green" });
});

test("ciAction with autoMerge still waits on pending and no-checks, and fixes a failing head", () => {
  assert.deepEqual(ciAction(pr("pending"), fresh, 3, true), { kind: "wait", ci: "pending" });
  assert.deepEqual(ciAction(pr("no-checks"), fresh, 3, true), { kind: "wait", ci: "none" });
  assert.deepEqual(ciAction(pr("failing", "abc"), fresh, 3, true), { kind: "fix", ci: "failing", attempt: 1, headSha: "abc" });
});

// Cycle 2: the Verify gate. A configured gate decides what a green head does; a failed Verify at the head
// joins the failing checks so the usual fix / give-up path runs unchanged.
const gateOf = (over: Partial<VerifyGate> = {}): VerifyGate => ({
  configured: true,
  status: null,
  verifySha: null,
  verifiedSha: null,
  secondReview: null,
  ...over,
});

test("ciAction asks for Verify on a green head that has no run yet, even with autoMerge", () => {
  const want = { kind: "verify", ci: "green", headSha: "abc" };
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, false, gateOf()), want);
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, gateOf()), want);
  // A run for an older head does not count for this one.
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, gateOf({ status: "passed", verifySha: "old", verifiedSha: "old" })), want);
});

test("ciAction waits while Verify is queued or running at the head", () => {
  for (const status of ["queued", "running"] as const) {
    assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, gateOf({ status, verifySha: "abc" })), { kind: "wait", ci: "green" });
  }
});

test("ciAction merges a verified green head with autoMerge, and waits without it", () => {
  const verified = gateOf({ status: "passed", verifySha: "abc", verifiedSha: "abc" });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, verified), { kind: "merge", ci: "green", headSha: "abc" });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, false, verified), { kind: "wait", ci: "green" });
});

test("ciAction treats a failed Verify at the head as a failing check named Verify, then gives up at maxFixes", () => {
  const failed = gateOf({ status: "failed", verifySha: "abc" });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, failed), { kind: "fix", ci: "failing", attempt: 1, headSha: "abc" });
  assert.deepEqual(ciAction(pr("green", "abc"), { fixedSha: "abc", attempts: 1 }, 3, true, failed), { kind: "wait", ci: "failing" });
  assert.deepEqual(ciAction(pr("green", "def"), { fixedSha: "abc", attempts: 3 }, 3, true, gateOf({ status: "failed", verifySha: "def" })), {
    kind: "give-up",
    ci: "failing",
    reason: "CI still failing after 3 fix attempts: Verify",
  });
  // Next to a failing GitHub check, Verify is listed too.
  const both = ciAction(pr("failing", "abc"), { fixedSha: "old", attempts: 3 }, 3, true, failed);
  assert.deepEqual(both, { kind: "give-up", ci: "failing", reason: "CI still failing after 3 fix attempts: CI / test, Verify" });
});

test("ciAction with an unconfigured gate behaves as with no gate", () => {
  const off = gateOf({ configured: false });
  for (const state of ["pending", "green", "failing", "no-checks"] as const) {
    for (const autoMerge of [false, true]) {
      assert.deepEqual(ciAction(pr(state), fresh, 3, autoMerge, off), ciAction(pr(state), fresh, 3, autoMerge));
    }
  }
});

test("ciAction counts a failed orchestrator/verify status and a failed Verify run as the one Verify failure", () => {
  const failing = { ...pr("failing"), failing: [{ name: "orchestrator/verify", url: "", runId: null }] };
  const failed = gateOf({ status: "failed", verifySha: "abc" });
  // One fix, not two: the failing list names Verify once (read through the maxFixes 0 skip reason).
  assert.deepEqual(ciAction(failing, fresh, 3, false, failed), { kind: "fix", ci: "failing", attempt: 1, headSha: "abc" });
  assert.deepEqual(ciAction(failing, fresh, 0, false, failed), {
    kind: "skip",
    ci: "failing",
    headSha: "abc",
    reason: "Fix CI is off (maxFixes 0); failing: Verify",
  });
});

test("ciAction on a green PR with Verify running waits", () => {
  assert.deepEqual(ciAction(pr("green"), fresh, 3, true, gateOf({ status: "running", verifySha: "abc" })), { kind: "wait", ci: "green" });
});

// The second Review's hold: a green head with changed high-risk files waits for a person, never asks for
// Verify (it is already verified) and never merges. It applies with or without a verify block.
test("ciAction waits on a green, verified head held by the second Review, even with autoMerge", () => {
  const verified = { status: "passed" as const, verifySha: "abc", verifiedSha: "abc" };
  for (const stale of [["server/auth.ts"], null]) {
    const held = gateOf({ ...verified, secondReview: { stale } });
    assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, held), { kind: "wait", ci: "green" });
    assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, false, held), { kind: "wait", ci: "green" });
  }
});

test("ciAction waits on a stale head when the repo has no verify block", () => {
  const held = gateOf({ configured: false, secondReview: { stale: ["server/auth.ts"] } });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, held), { kind: "wait", ci: "green" });
});

test("ciAction merges a green head once the second Review has cleared it", () => {
  const cleared = gateOf({ status: "passed", verifySha: "abc", verifiedSha: "abc", secondReview: { stale: [] } });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, cleared), { kind: "merge", ci: "green", headSha: "abc" });
  const noVerify = gateOf({ configured: false, secondReview: { stale: [] } });
  assert.deepEqual(ciAction(pr("green", "abc"), fresh, 3, true, noVerify), { kind: "merge", ci: "green", headSha: "abc" });
});

test("secondReviewHold returns the second Review's reason only when it alone holds the merge", () => {
  // Arrange: Verify passed at this head in two gates, so only the second Review can hold it
  const verified = { configured: true, status: "passed", verifySha: "abc", verifiedSha: "abc" } as const;
  const held: VerifyGate = { ...verified, secondReview: { stale: ["server/auth.ts"] } };
  const verifyHeld: VerifyGate = { configured: true, status: "failed", verifySha: "abc", verifiedSha: null, secondReview: { stale: ["server/auth.ts"] } };
  const allowed: VerifyGate = { ...verified, secondReview: { stale: [] } };
  // Act and assert
  assert.equal(secondReviewHold(held, pr("green")), "High-risk files changed since the second Review: server/auth.ts");
  assert.equal(secondReviewHold(verifyHeld, pr("green")), null);
  assert.equal(secondReviewHold(allowed, pr("green")), null);
});
