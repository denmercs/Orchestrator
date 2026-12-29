import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCK_CAUSES, type BlockCause } from "./block-cause";
import { bump, clearCauses, formatTally, nextRecovery, parseTally, type Tally } from "./recovery";

const CAP = 2;

// Causes that retry under the cap, and how.
const RETRY_HOW = {
  "session-died": "restart",
  "provider-error": "restart-after-backoff",
  "context-full": "fresh-compact",
  idle: "nudge",
  ceremony: "nudge",
  "bad-output": "nudge",
  "same-test-failing": "nudge",
  "pr-conflict": "merge-main",
} as const;

const ESCALATE_AT_ONCE: BlockCause[] = ["cost-ceiling", "second-review", "guardrail", "verify", "ci", "permission", "paused"];

for (const [cause, how] of Object.entries(RETRY_HOW) as [keyof typeof RETRY_HOW, string][]) {
  test(`${cause} retries by ${how} under the cap`, () => {
    // Arrange/Act: no attempts yet, and one attempt left under a cap of 2.
    const first = nextRecovery(cause, {}, { cap: CAP });
    const last = nextRecovery(cause, { [cause]: CAP - 1 }, { cap: CAP });
    // Assert
    assert.equal(first.action, "retry");
    assert.equal(first.action === "retry" && first.how, how);
    assert.equal(last.action, "retry");
  });

  test(`${cause} ${cause === "same-test-failing" ? "advises" : "escalates"} at the cap`, () => {
    const atCap = nextRecovery(cause, { [cause]: CAP }, { cap: CAP });
    assert.equal(atCap.action, cause === "same-test-failing" ? "advise" : "escalate");
  });

  test(`${cause} counts only its own cause`, () => {
    // Another cause being at the cap must not affect this one.
    const other = cause === "idle" ? "ceremony" : "idle";
    assert.equal(nextRecovery(cause, { [other]: CAP }, { cap: CAP }).action, "retry");
  });

  test(`${cause} escalates or advises at once when the cap is 0`, () => {
    const result = nextRecovery(cause, {}, { cap: 0 });
    assert.equal(result.action, cause === "same-test-failing" ? "advise" : "escalate");
  });
}

test("provider-error backs off 60 s on the first attempt and 300 s on the second", () => {
  const first = nextRecovery("provider-error", {}, { cap: CAP });
  const second = nextRecovery("provider-error", { "provider-error": 1 }, { cap: CAP });
  assert.equal(first.action === "retry" && first.delaySec, 60);
  assert.equal(second.action === "retry" && second.delaySec, 300);
});

test("usage-limit waits until the reset time and never counts, whatever the tally and cap", () => {
  const result = nextRecovery("usage-limit", { "usage-limit": 99 }, { cap: 0, until: "2026-12-12T20:00:00Z" });
  assert.deepEqual(result, { action: "wait", until: "2026-12-12T20:00:00Z" });
});

for (const cause of ESCALATE_AT_ONCE) {
  test(`${cause} escalates at once, even with no attempts used`, () => {
    assert.equal(nextRecovery(cause, {}, { cap: CAP }).action, "escalate");
  });
}

test("every block cause has a policy row", () => {
  const covered = new Set<string>([...Object.keys(RETRY_HOW), ...ESCALATE_AT_ONCE, "usage-limit"]);
  assert.deepEqual([...BLOCK_CAUSES].filter((c) => !covered.has(c)), []);
});

test("parseTally reads cause:count pairs into a tally", () => {
  assert.deepEqual(parseTally("same-test-failing:2,idle:1"), { "same-test-failing": 2, idle: 1 });
});

test("parseTally ignores unknown causes and bad counts but keeps the good pairs", () => {
  // Arrange: one unknown cause, three bad counts, a missing colon, and two good pairs.
  const raw = "bogus:3,idle:x,ceremony:-1,session-died:1.5,provider-error,context-full:2, idle:1";
  assert.deepEqual(parseTally(raw), { "context-full": 2, idle: 1 });
});

test("parseTally gives an empty tally for null, undefined and empty input", () => {
  assert.deepEqual(parseTally(null), {});
  assert.deepEqual(parseTally(undefined), {});
  assert.deepEqual(parseTally(""), {});
});

test("formatTally round-trips a tally in a stable order, and an empty tally is null", () => {
  const tally = parseTally("same-test-failing:2,idle:1");
  const text = formatTally(tally);
  assert.deepEqual(parseTally(text), tally);
  // Same tally built in the other order formats the same way.
  assert.equal(formatTally({ idle: 1, "same-test-failing": 2 }), text);
  assert.equal(formatTally({ "same-test-failing": 2, idle: 1 }), text);
  assert.equal(formatTally({}), null);
  assert.equal(formatTally({ idle: 0 }), null);
});

test("bump returns a new tally with one more for that cause and leaves the old one alone", () => {
  const before: Tally = { idle: 1 };
  const after = bump(before, "idle");
  const other = bump(after, "ceremony");
  assert.deepEqual(after, { idle: 2 });
  assert.deepEqual(other, { idle: 2, ceremony: 1 });
  assert.deepEqual(before, { idle: 1 });
});

test("clearCauses returns a new tally without the named causes and leaves the old one alone", () => {
  const before: Tally = { idle: 1, ceremony: 2, "session-died": 1 };
  const after = clearCauses(before, ["idle", "ceremony"]);
  assert.deepEqual(after, { "session-died": 1 });
  assert.deepEqual(before, { idle: 1, ceremony: 2, "session-died": 1 });
});

test("any tally of known causes with positive counts survives formatTally then parseTally", () => {
  // Arrange: a small seeded generator, so a failure reproduces
  let seed = 20261212;
  const next = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % max;
  };
  for (let round = 0; round < 200; round++) {
    const tally: Tally = {};
    for (const cause of BLOCK_CAUSES) if (next(2)) tally[cause] = 1 + next(9);

    // Act
    const text = formatTally(tally);

    // Assert: the empty tally is null; any other reads back equal
    assert.deepEqual(parseTally(text), tally);
    if (Object.keys(tally).length === 0) assert.equal(text, null);
  }
});

test("once advised, same-test-failing escalates at the cap instead of advising again", () => {
  // Arrange + Act: the advisor already ran; the tally is at the cap
  const result = nextRecovery("same-test-failing", { "same-test-failing": 2 }, { cap: 2, advised: true });

  // Assert
  assert.deepEqual(result, { action: "escalate", atCap: true });
});

test("once advised, one more same-test-failing detection escalates even under the cap", () => {
  const result = nextRecovery("same-test-failing", { "same-test-failing": 1 }, { cap: 2, advised: true });
  assert.deepEqual(result, { action: "escalate", atCap: true });
});

test("once advised, the first same-test-failing detection still gets one nudge", () => {
  const result = nextRecovery("same-test-failing", {}, { cap: 2, advised: true });
  assert.deepEqual(result, { action: "retry", how: "nudge" });
});

test("advised only changes same-test-failing", () => {
  const result = nextRecovery("idle", { idle: 1 }, { cap: 2, advised: true });
  assert.deepEqual(result, { action: "retry", how: "nudge" });
});
