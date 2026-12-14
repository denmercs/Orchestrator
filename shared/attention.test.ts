import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionFor, ORDER, type AttentionStory } from "./attention";

const SINCE = Date.parse("2026-01-02T00:00:00Z");

function story(over: Partial<AttentionStory> = {}): AttentionStory {
  return {
    repo: "/r", initiative: "init one", id: "A5", title: "Build it", status: "todo",
    blockCause: null, blockedAt: null, mergedAt: null, activity: [],
    verify: null, coverage: null, ...over,
  };
}

test("a story blocked now is listed with its plain cause, even if it blocked before since", () => {
  // Arrange: blocked a week before the window, still blocked.
  const s = story({ status: "blocked", blockCause: "same-test-failing", blockedAt: "2025-12-25T10:00:00Z" });
  // Act
  const items = attentionFor([s], SINCE);
  // Assert
  assert.deepEqual(items, [{
    story: { repo: "/r", initiative: "init one", id: "A5", title: "Build it" },
    kind: "blocked",
    reason: "blocked: the same tests keep failing",
    link: "/story/A5?repo=%2Fr&initiative=init%20one",
    at: "2025-12-25T10:00:00Z",
  }]);
});

test("a block decision line at or after since lists a story that was unblocked since; before since does not", () => {
  const line = (at: string) => ({ at, who: "loop" as const, text: "blocked", story: "A5", kind: "block" as const, why: "usage-limit: plan hit its cap" });
  const after = attentionFor([story({ activity: [line("2026-01-02T00:00:00Z")] })], SINCE);
  assert.equal(after.length, 1);
  assert.equal(after[0].kind, "blocked");
  assert.equal(after[0].reason, "blocked: the plan's usage limit was hit");
  assert.equal(after[0].at, "2026-01-02T00:00:00Z");
  assert.deepEqual(attentionFor([story({ activity: [line("2026-01-01T23:59:59Z")] })], SINCE), []);
});

test("a story blocked now and with a block line still gets one blocked item", () => {
  const s = story({
    status: "blocked", blockCause: "idle", blockedAt: "2026-01-03T00:00:00Z",
    activity: [{ at: "2026-01-03T00:00:00Z", who: "loop", text: "blocked", story: "A5", kind: "block", why: "idle: no edits" }],
  });
  const items = attentionFor([s], SINCE);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, "blocked: it stopped making edits");
});

test("an alert line at or after since is listed; before since and other stories' lines are not", () => {
  const alert = (at: string) => ({ at, who: "loop" as const, text: "paged you", story: "A5", kind: "alert" as const, why: "needs a person" });
  const hit = attentionFor([story({ activity: [alert("2026-01-02T08:00:00Z"), alert("2026-01-03T08:00:00Z")] })], SINCE);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].kind, "alert");
  assert.equal(hit[0].at, "2026-01-03T08:00:00Z");
  assert.deepEqual(attentionFor([story({ activity: [alert("2026-01-01T00:00:00Z")] })], SINCE), []);
});

const line = (kind: "cost" | "advisor", at: string) => ({ at, who: "loop" as const, text: kind, story: "A5", kind });

test("over-cap: a story merged at or after since with a cost line is listed; no cost line or merged before since is not", () => {
  const hit = attentionFor([story({ mergedAt: "2026-01-02T00:00:00Z", activity: [line("cost", "2026-01-01T12:00:00Z")] })], SINCE);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].kind, "over-cap");
  assert.equal(hit[0].reason, "merged past its cost cap");
  assert.equal(hit[0].at, "2026-01-02T00:00:00Z");
  assert.deepEqual(attentionFor([story({ mergedAt: "2026-01-02T00:00:00Z" })], SINCE), []);
  assert.deepEqual(attentionFor([story({ mergedAt: "2026-01-01T23:59:59Z", activity: [line("cost", "2026-01-01T12:00:00Z")] })], SINCE), []);
});

test("scope: files outside scope at or after since are named; none or before since is not listed", () => {
  const hit = attentionFor([story({ verify: { at: "2026-01-02T00:00:00Z", outOfScope: ["a.ts", "b.ts"] } })], SINCE);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].kind, "scope");
  assert.match(hit[0].reason, /a\.ts, b\.ts/);
  assert.deepEqual(attentionFor([story({ verify: { at: "2026-01-02T00:00:00Z", outOfScope: [] } })], SINCE), []);
  assert.deepEqual(attentionFor([story({ verify: { at: "2026-01-01T23:59:59Z", outOfScope: ["a.ts"] } })], SINCE), []);
});

test("untested: changed lines without tests at or after since link to the coverage page; zero or before since is not listed", () => {
  const hit = attentionFor([story({ coverage: { at: "2026-01-02T00:00:00Z", untestedChanged: 3 } })], SINCE);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].kind, "untested");
  assert.equal(hit[0].reason, "3 changed lines have no test");
  assert.equal(hit[0].link, "/coverage?repo=%2Fr&initiative=init%20one&story=A5");
  assert.deepEqual(attentionFor([story({ coverage: { at: "2026-01-02T00:00:00Z", untestedChanged: 0 } })], SINCE), []);
  assert.deepEqual(attentionFor([story({ coverage: { at: "2026-01-01T23:59:59Z", untestedChanged: 3 } })], SINCE), []);
});

test("advisor: one item for advisor lines at or after since; before since is not listed", () => {
  const hit = attentionFor([story({ activity: [line("advisor", "2026-01-02T00:00:00Z"), line("advisor", "2026-01-03T00:00:00Z")] })], SINCE);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].kind, "advisor");
  assert.equal(hit[0].reason, "used the advisor");
  assert.equal(hit[0].at, "2026-01-03T00:00:00Z");
  assert.deepEqual(attentionFor([story({ activity: [line("advisor", "2026-01-01T23:59:59Z")] })], SINCE), []);
});

test("items come ordered blocked > alert > over-cap > scope > untested > advisor, newest first within a kind, and the same input gives the same output", () => {
  // Arrange: input order is the reverse of the expected order, and the older blocked story comes first.
  const s1 = story({
    id: "S1", coverage: { at: "2026-01-05T00:00:00Z", untestedChanged: 1 },
    activity: [line("advisor", "2026-01-05T00:00:00Z")],
  });
  const s2 = story({
    id: "S2", status: "blocked", blockCause: "idle", blockedAt: "2026-01-03T00:00:00Z",
    mergedAt: "2026-01-04T00:00:00Z", activity: [line("cost", "2026-01-03T12:00:00Z")],
  });
  const s3 = story({
    id: "S3", status: "blocked", blockCause: "idle", blockedAt: "2026-01-06T00:00:00Z",
    activity: [{ at: "2026-01-02T08:00:00Z", who: "loop" as const, text: "paged you", story: "S3", kind: "alert" as const, why: "needs a person" }],
    verify: { at: "2026-01-02T09:00:00Z", outOfScope: ["a.ts"] },
  });
  const input = [s1, s2, s3];
  const before = structuredClone(input);
  // Act
  const first = attentionFor(input, SINCE);
  const second = attentionFor(input, SINCE);
  // Assert
  assert.deepEqual(first.map((i) => `${i.kind}:${i.story.id}`), [
    "blocked:S3", "blocked:S2", "alert:S3", "over-cap:S2", "scope:S3", "untested:S1", "advisor:S1",
  ]);
  assert.deepEqual(ORDER, ["blocked", "alert", "over-cap", "scope", "untested", "advisor"]);
  assert.deepEqual(second, first);
  assert.deepEqual(input, before);
});

test("a story blocked now with no blocked_at takes the time of its newest block line, so it sorts by that time", () => {
  // Arrange: two blocked stories; the one with no blocked_at has a newer block line.
  const line = (id: string, at: string) => ({ at, who: "loop" as const, text: "blocked", story: id, kind: "block" as const, why: "idle: x" });
  const noStamp = story({ id: "A1", status: "blocked", blockCause: "idle", activity: [line("A1", "2026-01-05T00:00:00Z")] });
  const stamped = story({ id: "A2", status: "blocked", blockCause: "idle", blockedAt: "2026-01-04T00:00:00Z" });

  // Act
  const items = attentionFor([stamped, noStamp], SINCE);

  // Assert
  assert.deepEqual(items.map((i) => [i.story.id, i.at]), [["A1", "2026-01-05T00:00:00Z"], ["A2", "2026-01-04T00:00:00Z"]]);
});
