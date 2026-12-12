import assert from "node:assert/strict";
import { test } from "node:test";
import type { VerifyGate, VerifyRun } from "../shared/verify";
import { verifyChip, verifyFailedSentence } from "./control-room-verify";

const SHA_A = "abc1234def5678abc1234def5678abc1234def56";
const SHA_B = "fed9876cba5432fed9876cba5432fed9876cba54";
const gate = (over: Partial<VerifyGate> = {}): VerifyGate => ({ configured: true, status: null, verifySha: null, verifiedSha: null, secondReview: null, ...over });
const label = (meta: Record<string, string>, g: VerifyGate) => verifyChip({ pr: "7", ...meta }, g).verifyLabel;

test("a run in flight reads Verifying with the short sha", () => {
  assert.equal(label({}, gate({ status: "running", verifySha: SHA_A })), "Verifying abc1234");
  assert.equal(label({}, gate({ status: "queued", verifySha: SHA_A })), "Verifying abc1234");
});

test("a queued run names the repo whose other run holds the slot, while a running one is unchanged", () => {
  const chip = (g: VerifyGate) => verifyChip({ pr: "7" }, g, "/x/Orchestrator").verifyLabel;
  assert.equal(chip(gate({ status: "queued", verifySha: SHA_A })), "Verify queued (another run holds Orchestrator)");
  assert.equal(chip(gate({ status: "running", verifySha: SHA_A })), "Verifying abc1234");
});

test("a passed run reads Verified with the short sha", () => {
  assert.equal(label({}, gate({ status: "passed", verifySha: SHA_A, verifiedSha: SHA_A })), "Verified abc1234");
});

test("a failed run reads Verify failed", () => {
  assert.equal(label({}, gate({ status: "failed", verifySha: SHA_A })), "Verify failed");
});

test("a new run after an earlier pass at another commit reads Re-verifying", () => {
  assert.equal(label({}, gate({ status: "running", verifySha: SHA_B, verifiedSha: SHA_A })), "Re-verifying");
});

test("a repo with no verify commands reads Not verified, only once there is a PR", () => {
  assert.equal(label({}, gate({ configured: false })), "Not verified: no verify commands");
  assert.equal(label({ pr: "" }, gate({ configured: false })), null);
  assert.equal(verifyChip({ pr: "7" }, gate({ configured: false })).verify, "skipped");
});

test("the chip carries the raw status and verified sha for the page", () => {
  const chip = verifyChip({ pr: "7" }, gate({ status: "passed", verifySha: SHA_A, verifiedSha: SHA_A }));
  assert.equal(chip.verify, "passed");
  assert.equal(chip.verifiedSha, SHA_A);
});

const run = (over: Partial<VerifyRun> = {}): VerifyRun => ({
  sha: SHA_A, tree: "t", ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 900, tail: "boom" }], reason: null, scope: "off",
  storyId: "S1", trigger: "new-head", base: "origin/main", at: "2026-12-01T10:00:00.000Z", ...over,
});

test("a failed command reads its exit code, with root causes and flaky tests only when testorch is present", () => {
  assert.equal(verifyFailedSentence(run()), "Verify failed at abc1234: `npm test` exited 1");
  const testorch = { flaky: ["a"], groups: [{ cause: "x", tests: ["t1"] }, { cause: "y", tests: ["t2"] }], failed: 2 };
  assert.equal(verifyFailedSentence(run({ testorch })), "Verify failed at abc1234: `npm test` exited 1 (2 root causes, 1 flaky ignored)");
  assert.equal(verifyFailedSentence(run({ testorch: null })), "Verify failed at abc1234: `npm test` exited 1");
});

test("a timed-out command says so, and a scope failure names the files outside the plan", () => {
  const timedOut = run({ commands: [{ cmd: "npm test", exit: null, ms: 9, tail: "" }] });
  assert.equal(verifyFailedSentence(timedOut), "Verify failed at abc1234: `npm test` timed out");
  const scope = run({ commands: [{ cmd: "npm test", exit: 0, ms: 9, tail: "" }], scope: { outOfScope: ["shared/stuck.ts", "a.ts"], explained: [] } });
  assert.equal(verifyFailedSentence(scope), "Verify failed at abc1234: the story changed files outside its plan: shared/stuck.ts, a.ts");
});
