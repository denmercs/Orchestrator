// Pure report functions for the Verify SC-3 measurement: split, metrics, Fisher test, verdict, render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitStories, summarize, fisherTwoSided, verdict, render, withHandWritten, HAND_WRITTEN } from "./report.mjs";

const WINDOW = { ciStart: "2026-11-21T02:41:45Z", verifyAt: "2026-12-11T20:25:10Z", cutoff: "2026-12-13T00:00:00Z" };
const story = (id, mergedAt, extra = {}) => ({ initiative: "i", id, mergedAt, ...extra });

test("splitStories: each boundary lands on the right side", () => {
  // Arrange: one story just outside and one exactly on every boundary
  const stories = [
    story("pre-ci", "2026-11-21T02:41:44Z"),
    story("at-ci", WINDOW.ciStart),
    story("at-verify", WINDOW.verifyAt),
    story("after-verify", "2026-12-11T20:25:11Z", { verifyRan: true }),
    story("at-cutoff", WINDOW.cutoff),
    story("post-cutoff", "2026-12-13T00:00:01Z"),
  ];
  // Act
  const { before, after, afterVerified } = splitStories(stories, WINDOW);
  // Assert: the Verify PR itself counts as before; pre-CI and post-cutoff are dropped
  assert.deepEqual(before.map((s) => s.id), ["at-ci", "at-verify"]);
  assert.deepEqual(after.map((s) => s.id), ["after-verify", "at-cutoff"]);
  assert.deepEqual(afterVerified.map((s) => s.id), ["after-verify"]);
});

test("splitStories: a story with no usable merge time is dropped", () => {
  const { before, after } = splitStories([story("x", undefined), story("y", "garbage")], WINDOW);
  assert.deepEqual([before.length, after.length], [0, 0]);
});

test("summarize: means and shares, with unknown review rounds left out of first-pass green", () => {
  // Arrange: S3 has 1 failed run, S4 has no review_rounds (unknown), S2 needed a second review
  const side = [
    { failedCi: 0, reviewRounds: 1 },
    { failedCi: 0, reviewRounds: 2 },
    { failedCi: 1, reviewRounds: 1 },
    { failedCi: 3, reviewRounds: null },
  ];
  // Act
  const s = summarize(side);
  // Assert
  assert.equal(s.stories, 4);
  assert.equal(s.meanFixRounds, 1);
  assert.equal(s.withFixRounds, 2);
  assert.equal(s.shareWithFixRounds, 0.5);
  assert.deepEqual([s.firstPassKnown, s.firstPassGreen, s.firstPassUnknown], [3, 1, 1]);
  assert.equal(s.shareFirstPassGreen, 1 / 3);
});

test("summarize: a Verify-triggered Fix CI round counts even when no CI run failed", () => {
  // Arrange: failedCi 0 but the loop started Fix CI once (Verify failed on the head); another story only has fix_attempts
  const side = [
    { failedCi: 0, fixCiStarted: 1, fixAttempts: 1, reviewRounds: 1 },
    { failedCi: 0, fixCiStarted: 0, fixAttempts: 2, reviewRounds: 1 },
    { failedCi: 1, fixCiStarted: 0, fixAttempts: 0, reviewRounds: 1 },
    { failedCi: 0, fixCiStarted: 0, fixAttempts: 0, reviewRounds: 1 },
  ];
  // Act
  const s = summarize(side);
  // Assert: the largest signal per story, so (1 + 2 + 1 + 0) / 4; only the last story is first-pass green
  assert.equal(s.meanFixRounds, 1);
  assert.equal(s.withFixRounds, 3);
  assert.equal(s.firstPassGreen, 1);
});

test("summarize: an empty side has no rates, not NaN", () => {
  const s = summarize([]);
  assert.equal(s.stories, 0);
  assert.equal(s.meanFixRounds, null);
  assert.equal(s.shareWithFixRounds, null);
  assert.equal(s.shareFirstPassGreen, null);
});

test("fisherTwoSided: matches known values", () => {
  assert.ok(Math.abs(fisherTwoSided(3, 1, 1, 3) - 34 / 70) < 1e-9);
  assert.ok(Math.abs(fisherTwoSided(1, 9, 11, 3) - 0.0027585) < 1e-6);
  assert.equal(fisherTwoSided(5, 5, 5, 5), 1);
  assert.equal(fisherTwoSided(0, 0, 0, 0), 1);
});

test("fisherTwoSided: p stays in [0, 1] and ignores swapped rows or columns, over a sweep of tables", () => {
  // Arrange + Act + Assert: every table with cells 0..6 (no property-test library in this repo)
  for (let a = 0; a <= 6; a++) for (let b = 0; b <= 6; b++) for (let c = 0; c <= 6; c++) for (let d = 0; d <= 6; d++) {
    const p = fisherTwoSided(a, b, c, d);
    assert.ok(p >= 0 && p <= 1, `p out of range for ${[a, b, c, d]}: ${p}`);
    assert.ok(Math.abs(p - fisherTwoSided(c, d, a, b)) < 1e-9, `rows swapped differ for ${[a, b, c, d]}`);
    assert.ok(Math.abs(p - fisherTwoSided(b, a, d, c)) < 1e-9, `columns swapped differ for ${[a, b, c, d]}`);
  }
});

const sideOf = (n, withFail) => Array.from({ length: n }, (_, i) => ({ failedCi: i < withFail ? 1 : 0, fixCiStarted: 0, fixAttempts: 0 }));

test("verdict: too small under 12 per side, or p at or above 0.05", () => {
  assert.match(verdict(sideOf(11, 11), sideOf(20, 0)).text, /too small to say/i);
  assert.match(verdict(sideOf(30, 15), sideOf(12, 5)).text, /too small to say/i);
});

test("verdict: a clear drop is reported with its numbers, a clear rise is not called a cut", () => {
  const drop = verdict(sideOf(40, 30), sideOf(12, 2));
  assert.match(drop.text, /cut/i);
  assert.ok(drop.p < 0.05);
  const rise = verdict(sideOf(40, 2), sideOf(12, 10));
  assert.doesNotMatch(rise.text, /cut Fix CI/i);
  assert.match(rise.text, /rose|higher|more/i);
});

const snapshot = {
  ciStart: WINDOW.ciStart, verifyAt: WINDOW.verifyAt, cutoff: WINDOW.cutoff,
  stories: [
    story("b1", "2026-11-25T10:00:00Z", { pr: 1, failedCi: 2, fixCiStarted: 0, fixAttempts: 1, reviewRounds: 2, verifyFailed: 0, verifyRan: false }),
    story("b2", "2026-11-26T10:00:00Z", { pr: 2, failedCi: 0, fixCiStarted: 0, fixAttempts: 0, reviewRounds: 1, verifyFailed: 0, verifyRan: false }),
    story("a1", "2026-12-12T10:00:00Z", { pr: 3, failedCi: 0, fixCiStarted: 1, fixAttempts: 0, reviewRounds: null, verifyFailed: 2, verifyRan: true }),
    story("a2", "2026-12-12T11:00:00Z", { pr: 4, failedCi: 1, fixCiStarted: 1, fixAttempts: 1, reviewRounds: 1, verifyFailed: 1, verifyRan: false }),
  ],
};

test("render: date split, counts, rates, sensitivity, Verify failures, holdout and method", () => {
  const out = render(snapshot);
  assert.match(out, /2026-11-21T02:41:45Z/);
  assert.match(out, /2026-12-11T20:25:10Z/);
  assert.match(out, /2026-12-13T00:00:00Z/);
  assert.match(out, /Before Verify \| 2 \|/);
  assert.match(out, /After Verify \| 2 \|/);
  assert.match(out, /After, Verify ran \| 1 \|/);
  assert.match(out, /Mean Fix CI rounds per story/);
  assert.match(out, /First-pass green/);
  assert.match(out, /2 of 2 stories had a `Verify failed on` line \(3 in total\)\./);
  // a1 has no failed CI run but a Fix CI start (Verify-triggered); a2 has a failed run: both count as Fix CI rounds
  assert.match(out, /After Verify \| 2 \| 1\.00 \| 2 \(100%\)/);
  assert.match(out, /no holdout/i);
  assert.match(out, /## How each number was computed/);
  assert.match(out, /Too small to say/);
});

test("render: same snapshot gives the same bytes", () => {
  assert.equal(render(snapshot), render(structuredClone(snapshot)));
});

test("withHandWritten: keeps the hand-written tail, adds the marker when there is none", () => {
  const existing = `old generated\n${HAND_WRITTEN}\n## Verdict\nKept line.\n`;
  assert.equal(withHandWritten("new generated\n", existing), `new generated\n${HAND_WRITTEN}\n## Verdict\nKept line.\n`);
  assert.equal(withHandWritten("new generated\n", undefined), `new generated\n${HAND_WRITTEN}\n`);
});
