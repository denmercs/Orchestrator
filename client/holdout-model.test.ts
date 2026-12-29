import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoComparison } from "../shared/holdout";
import { holdoutRows } from "./holdout-model";

const stats = { n: 4, success: 0.75, tokens: 12_500, exploration: 800, rounds: 1.5, fixes: 0.25 };
const repo: RepoComparison = { repo: "/work/app", memory: stats, holdout: { ...stats, n: 2, success: 0.5, tokens: 20_000, exploration: 1_600, rounds: 2, fixes: 1 }, off: null };

test("holdoutRows lists task success, tokens, exploration, rounds and CI fixes, in that order", () => {
  const { rows } = holdoutRows(repo);
  assert.deepEqual(rows.map((row) => row.label), ["Task success", "Tokens", "Exploration", "Review rounds", "CI fixes"]);
});

test("holdoutRows shows each arm's value and n per arm", () => {
  const { head, rows } = holdoutRows(repo);
  assert.deepEqual(head, { memory: "Memory (n 4)", holdout: "Holdout (n 2)" });
  assert.deepEqual(rows[0], { label: "Task success", memory: "75%", holdout: "50%" });
  assert.deepEqual(rows[1], { label: "Tokens", memory: "12.5k", holdout: "20k" });
  assert.deepEqual(rows[2], { label: "Exploration", memory: "800", holdout: "1.6k" });
  assert.deepEqual(rows[3], { label: "Review rounds", memory: "1.5", holdout: "2" });
  assert.deepEqual(rows[4], { label: "CI fixes", memory: "0.25", holdout: "1" });
});

test("holdoutRows shows a dash for an arm with no stories", () => {
  const empty = { n: 0, success: null, tokens: null, exploration: null, rounds: null, fixes: null };
  const { head, rows } = holdoutRows({ ...repo, holdout: empty });
  assert.equal(head.holdout, "Holdout (n 0)");
  for (const row of rows) assert.equal(row.holdout, "—");
  assert.equal(rows[0].memory, "75%");
});

test("holdoutRows shows 999.6 tokens as 1k, not 1000", () => {
  const { rows } = holdoutRows({ ...repo, memory: { ...stats, tokens: 999.6 } });
  assert.equal(rows[1].memory, "1k");
});

test("holdoutRows has no off line while memory is on", () => {
  assert.equal(holdoutRows(repo).off, null);
});

test("holdoutRows says when memory went off, with each missed criterion", () => {
  const off = { at: "2026-12-29T15:00:00.000Z", memory: stats, holdout: stats, missed: ["Task success is lower with memory", "More CI fixes with memory"] };
  assert.deepEqual(holdoutRows({ ...repo, off }).off, { title: "Memory off since 2026-12-29", missed: off.missed });
});
