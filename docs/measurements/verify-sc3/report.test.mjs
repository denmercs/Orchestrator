// Pure report functions for the Verify SC-3 measurement: split, metrics, Fisher test, verdict, render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitStories } from "./report.mjs";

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

import { summarize, fisherTwoSided, verdict } from "./report.mjs";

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
  assert.equal(s.meanFailedCi, 1);
  assert.equal(s.withFailedCi, 2);
  assert.equal(s.shareWithFailedCi, 0.5);
  assert.deepEqual([s.firstPassKnown, s.firstPassGreen, s.firstPassUnknown], [3, 1, 1]);
  assert.equal(s.shareFirstPassGreen, 1 / 3);
});

test("summarize: an empty side has no rates, not NaN", () => {
  const s = summarize([]);
  assert.equal(s.stories, 0);
  assert.equal(s.meanFailedCi, null);
  assert.equal(s.shareWithFailedCi, null);
  assert.equal(s.shareFirstPassGreen, null);
});

test("fisherTwoSided: matches known values", () => {
  assert.ok(Math.abs(fisherTwoSided(3, 1, 1, 3) - 34 / 70) < 1e-9);
  assert.ok(Math.abs(fisherTwoSided(1, 9, 11, 3) - 0.0027585) < 1e-6);
  assert.equal(fisherTwoSided(5, 5, 5, 5), 1);
  assert.equal(fisherTwoSided(0, 0, 0, 0), 1);
});

const sideOf = (n, withFail) => Array.from({ length: n }, (_, i) => ({ failedCi: i < withFail ? 1 : 0 }));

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

import { render, withHandWritten, HAND_WRITTEN } from "./report.mjs";

const snapshot = {
  ciStart: WINDOW.ciStart, verifyAt: WINDOW.verifyAt, cutoff: WINDOW.cutoff,
  stories: [
    story("b1", "2026-11-25T10:00:00Z", { pr: 1, failedCi: 2, fixCiStarted: 0, fixAttempts: 1, reviewRounds: 2, verifyFailed: 0, verifyRan: false }),
    story("b2", "2026-11-26T10:00:00Z", { pr: 2, failedCi: 0, fixCiStarted: 0, fixAttempts: 0, reviewRounds: 1, verifyFailed: 0, verifyRan: false }),
    story("a1", "2026-12-12T10:00:00Z", { pr: 3, failedCi: 0, fixCiStarted: 0, fixAttempts: 0, reviewRounds: null, verifyFailed: 2, verifyRan: true }),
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
  assert.match(out, /Mean failed CI runs per story/);
  assert.match(out, /First-pass green/);
  assert.match(out, /3 stories? with `Verify failed on`|Verify failed on.*3/);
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
