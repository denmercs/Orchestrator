import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frontmatter } from "./harness-layout";
import type { StoryInput } from "./repo-targets";
import type { TelemetryRow } from "./context-telemetry";
import { armComparison, assignArm, memoryArm, readHoldout } from "./holdout";

test("memoryArm is stable per key and only gives memory or holdout", () => {
  // Same key, same arm: a rerun must never flip a story between arms.
  for (const key of ["agent-memory/S1", "other/S1", "x/S9"]) {
    assert.equal(memoryArm(key), memoryArm(key));
    assert.ok(["memory", "holdout"].includes(memoryArm(key)));
  }
});

test("memoryArm holds out about 1 story in 4", () => {
  // 400 distinct keys: the split should land near 100, not at all or all.
  const holdouts = Array.from({ length: 400 }, (_, i) => memoryArm(`initiative-${i}/S${i % 7}`)).filter((arm) => arm === "holdout").length;
  assert.ok(holdouts >= 80 && holdouts <= 120, `holdouts ${holdouts} of 400`);
});

function storyFile(head: string) {
  const file = join(mkdtempSync(join(tmpdir(), "holdout-")), "story.md");
  writeFileSync(file, `---\n${head}\n---\n\n# Story\n`);
  return file;
}
const armOf = (file: string) => frontmatter(readFileSync(file, "utf8")).memory_arm;
// A key per arm, found by search so the test doesn't depend on which keys hash where.
const keyFor = (arm: "memory" | "holdout") => Array.from({ length: 100 }, (_, i) => `k/S${i}`).find((key) => memoryArm(key) === arm)!;

test("assignArm writes the computed arm when the story has none", () => {
  const file = storyFile("status: open");
  assert.equal(assignArm(file, keyFor("holdout")), "holdout");
  assert.equal(armOf(file), "holdout");
  assert.equal(frontmatter(readFileSync(file, "utf8")).status, "open");
});

test("assignArm keeps an existing arm even when the hash disagrees", () => {
  // Hash says holdout, file says memory: the file wins so a rerun keeps its arm.
  const file = storyFile("memory_arm: memory");
  assert.equal(assignArm(file, keyFor("holdout")), "memory");
  assert.equal(armOf(file), "memory");
});

test("assignArm picks memory for a story that already loaded notes", () => {
  // It has seen notes already, so counting it as holdout would contaminate that arm.
  const file = storyFile("memory_loaded: server-good");
  assert.equal(assignArm(file, keyFor("holdout")), "memory");
  assert.equal(armOf(file), "memory");
});

test("assignArm ignores an invalid arm value and decides again", () => {
  const file = storyFile("memory_arm: maybe");
  assert.equal(assignArm(file, keyFor("holdout")), "holdout");
  assert.equal(armOf(file), "holdout");
});

// A merged story whose frontmatter carries the arm and the outcome counters.
const story = (id: string, head: Record<string, string | number>, initiative = "demo"): StoryInput => ({
  initiative,
  id,
  mergedAt: "2026-12-01",
  text: `---\n${Object.entries({ status: "merged", ...head }).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\n# ${id}\n`,
});
const turn = (id: string, agentId: string, used: number, chars?: number, initiative = "demo"): TelemetryRow => ({
  at: "2026-12-01T00:00:00Z",
  agentId,
  provider: "cursor",
  step: "implement",
  used,
  max: null,
  event: "turn",
  story: id,
  initiative,
  explore: chars === undefined ? null : { reads: 1, searches: 0, files: 1, chars, edited: false },
});

test("armComparison reports n, success share, medians and means per arm", () => {
  // Arrange: memory arm has 3 stories (one clean, two with a Review round or a CI fix); holdout has 1.
  const stories = [
    story("S1", { memory_arm: "memory", review_rounds: 0, fix_attempts: 0 }),
    story("S2", { memory_arm: "memory", review_rounds: 1, fix_attempts: 0 }),
    story("S3", { memory_arm: "memory", review_rounds: 0, fix_attempts: 3 }),
    story("S4", { memory_arm: "holdout", review_rounds: 2, fix_attempts: 1 }),
  ];
  const rows = [
    turn("S1", "a1", 100, 400),
    turn("S1", "a1", 200, 800), // a1's running total is 800 chars: only its last row counts
    turn("S1", "a2", 100, 400), // S1 tokens 400, exploration (800 + 400) / 4 = 300
    turn("S2", "b1", 1000, 4000), // S2 tokens 1000, exploration 1000
    turn("S3", "c1", 5000, 400), // S3 tokens 5000, exploration 100
    turn("S4", "d1", 700, 80),
  ];

  // Act
  const { memory, holdout } = armComparison(stories, rows);

  // Assert
  assert.deepEqual(memory, { n: 3, success: 1 / 3, tokens: 1000, exploration: 300, rounds: (1 + 2 + 1) / 3, fixes: 1 });
  assert.deepEqual(holdout, { n: 1, success: 0, tokens: 700, exploration: 20, rounds: 3, fixes: 1 });
});

test("armComparison leaves out stories with no arm and stories that are not merged", () => {
  const stories = [
    story("S1", { memory_arm: "memory" }),
    story("S2", {}),
    story("S3", { memory_arm: "holdout", status: "implementing" }),
    story("S4", { memory_arm: "maybe" }),
  ];
  const { memory, holdout } = armComparison(stories, []);
  assert.equal(memory.n, 1);
  assert.equal(holdout.n, 0);
});

test("armComparison tells initiatives apart when story ids repeat", () => {
  const stories = [story("S1", { memory_arm: "memory" }, "one"), story("S1", { memory_arm: "holdout" }, "two")];
  const rows = [turn("S1", "a", 50, undefined, "one"), turn("S1", "b", 900, undefined, "two")];
  const { memory, holdout } = armComparison(stories, rows);
  assert.equal(memory.tokens, 50);
  assert.equal(holdout.tokens, 900);
});

test("armComparison: an arm with no stories has n 0 and null numbers; a story with no rows has null tokens", () => {
  const empty = armComparison([story("S1", { memory_arm: "memory" })], []);
  assert.deepEqual(empty.holdout, { n: 0, success: null, tokens: null, exploration: null, rounds: null, fixes: null });
  assert.equal(empty.memory.n, 1);
  assert.equal(empty.memory.tokens, null);
  assert.equal(empty.memory.success, 1);
});

test("readHoldout returns one comparison per repo that has armed stories", async () => {
  // Arrange: repo a has armed stories, repo b only an unarmed one, repo c none.
  const byRepo: Record<string, StoryInput[]> = {
    "/a": [story("S1", { memory_arm: "memory" }), story("S2", { memory_arm: "holdout" })],
    "/b": [story("S1", {})],
    "/c": [],
  };
  const source = { stories: (repo: string) => byRepo[repo] ?? [], telemetry: async () => [turn("S1", "x", 300)] };

  // Act
  const { repos } = await readHoldout(["/a", "/b", "/c"], source);

  // Assert
  assert.deepEqual(repos.map((r) => r.repo), ["/a"]);
  assert.equal(repos[0].memory.n, 1);
  assert.equal(repos[0].memory.tokens, 300);
  assert.equal(repos[0].holdout.n, 1);
});

test("readHoldout skips a repo whose stories can't be read", async () => {
  const source = {
    stories: (repo: string) => {
      if (repo === "/bad") throw new Error("unreadable");
      return [story("S1", { memory_arm: "memory" })];
    },
    telemetry: async () => [],
  };
  const { repos } = await readHoldout(["/bad", "/good"], source);
  assert.deepEqual(repos.map((r) => r.repo), ["/good"]);
});
