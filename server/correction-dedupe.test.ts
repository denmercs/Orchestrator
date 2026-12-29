import assert from "node:assert/strict";
import { test } from "node:test";
import { activate, pickMatch, pruneCandidates, shouldActivate } from "./correction-dedupe";
import type { Note } from "./memory";
import { emptyNote } from "./repo-facts";

const correction = (slug: string, over: Partial<Note> = {}, sources: string[] = ["finding"]): Note => {
  const note = emptyNote(slug, "correction", "2026-12-01");
  note.status = "candidate";
  note.category = "testing";
  note.area = null;
  note.count = 1;
  note.extra.sources = sources;
  return Object.assign(note, over);
};

test("three mentions activate a candidate even when a source is not mechanical", () => {
  assert.equal(shouldActivate(correction("a", { count: 3 }, ["finding", "plan", "blocked"])), true);
});

test("two mechanical mentions activate a candidate, even from one story", () => {
  assert.equal(shouldActivate(correction("a", { count: 2, learned_in: ["S1"] }, ["finding", "ci-check"])), true);
});

test("two mentions stay candidates when one source is not mechanical", () => {
  assert.equal(shouldActivate(correction("a", { count: 2 }, ["finding", "plan"])), false);
  assert.equal(shouldActivate(correction("b", { count: 2 }, ["blocked", "review-finding"])), false);
});

test("one mention never activates", () => {
  assert.equal(shouldActivate(correction("a", { count: 1 }, ["finding"])), false);
});

test("a vetoed correction is never activated, and an active one is left alone", () => {
  assert.equal(shouldActivate(correction("a", { count: 5, extra: { vetoed: "wrong", sources: ["finding"] } })), false);
  assert.equal(shouldActivate(correction("b", { count: 5, status: "active" })), false);
});

test("activate sets the status and stamps activated_at, and does nothing when the rule fails", () => {
  const ready = correction("a", { count: 3 });
  activate(ready, "2026-12-29");
  assert.equal(ready.status, "active");
  assert.equal(ready.extra.activated_at, "2026-12-29");

  const notReady = correction("b", { count: 1 });
  activate(notReady, "2026-12-29");
  assert.equal(notReady.status, "candidate");
  assert.equal(notReady.extra.activated_at, undefined);

  const already = correction("c", { count: 9, status: "active", extra: { activated_at: "2026-12-01", sources: ["finding"] } });
  activate(already, "2026-12-29");
  assert.equal(already.extra.activated_at, "2026-12-01");
});

const six = (over: (i: number) => Partial<Note> = () => ({})) =>
  [1, 2, 3, 4, 5, 6].map((i) => correction(`n${i}`, { area: "server", count: 2, verified_at: "2026-12-10", ...over(i) }));

test("pruneCandidates expires the lowest count when an area holds six candidates", () => {
  const notes = six((i) => ({ count: i === 4 ? 1 : 2 }));
  assert.deepEqual(pruneCandidates(notes, "server").map((n) => n.slug), ["n4"]);
});

test("pruneCandidates breaks a count tie by the older verified_at, then by id", () => {
  const byAge = six((i) => ({ verified_at: i === 3 ? "2026-12-01" : "2026-12-10" }));
  assert.deepEqual(pruneCandidates(byAge, "server").map((n) => n.slug), ["n3"]);
  assert.deepEqual(pruneCandidates(six(), "server").map((n) => n.slug), ["n1"]);
});

test("pruneCandidates is quiet at five candidates and expires several when far over", () => {
  assert.deepEqual(pruneCandidates(six().slice(1), "server"), []);
  const eight = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => correction(`n${i}`, { area: "server", count: i }));
  assert.deepEqual(pruneCandidates(eight, "server").map((n) => n.slug), ["n1", "n2", "n3"]);
});

test("pruneCandidates ignores active notes, other areas and other note types", () => {
  const notes = [...six().slice(1), correction("act", { area: "server", status: "active", count: 0 }), correction("other", { area: "web", count: 0 })];
  assert.deepEqual(pruneCandidates(notes, "server"), []);
  const fact = emptyNote("f", "fact", "2026-12-01");
  fact.area = "server";
  assert.deepEqual(pruneCandidates([...six().slice(1), fact], "server"), []);
});

test("pruneCandidates caps the null-area bucket on its own", () => {
  const notes = [...six((i) => ({ area: null, count: i })), correction("x", { area: "server", count: 0 })];
  assert.deepEqual(pruneCandidates(notes, null).map((n) => n.slug), ["n1"]);
});

const bucket = { category: "testing", area: "server" as string | null, phrases: ["add a test"], existing: ["write a regression test", "cover the parser"] };

test("pickMatch accepts a phrase that exists in the same bucket", () => {
  assert.equal(pickMatch(bucket, "write a regression test"), "write a regression test");
});

test("pickMatch rejects none, a phrase from another bucket and an unknown phrase", () => {
  assert.equal(pickMatch(bucket, null), null);
  assert.equal(pickMatch(bucket, "name every file the story touches"), null);
  assert.equal(pickMatch(bucket, "something invented"), null);
  assert.equal(pickMatch(bucket, undefined), null);
});
