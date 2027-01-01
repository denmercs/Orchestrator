import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frontmatter } from "./harness-layout";
import type { StoryInput } from "./repo-targets";
import type { TelemetryRow } from "./context-telemetry";
import { armComparison, assignArm, checkAutoOff, memoryArm, passBar, readHoldout, readMemoryOff, scByProvider, scReport, storyProvider } from "./holdout";
import type { ArmPair, ArmStats } from "../shared/holdout";
import type { ActivityEntry } from "../shared/control-room";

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

const arm = (over: Partial<ArmStats> = {}): ArmStats => ({ n: 12, success: 0.8, tokens: 1000, exploration: 800, rounds: 1.3, fixes: 0.5, ...over });
const holdoutArm = arm({ exploration: 1000, rounds: 2 });
const pair = (memory: Partial<ArmStats> = {}, holdout: Partial<ArmStats> = {}): ArmPair => ({ memory: arm(memory), holdout: { ...holdoutArm, ...holdout } });

test("passBar passes when every criterion holds", () => {
  assert.deepEqual(passBar(pair()), []);
});

test("passBar names each missed criterion", () => {
  const missed = passBar(pair({ success: 0.5, exploration: 950, rounds: 1.8, tokens: 1100, fixes: 1 }, { success: 0.8, tokens: 1000, fixes: 0.5 }));
  assert.equal(missed.length, 5);
  assert.match(missed[0], /success/i);
  assert.match(missed[1], /exploration/i);
  assert.match(missed[2], /review rounds/i);
  assert.match(missed[3], /tokens/i);
  assert.match(missed[4], /CI fixes/i);
});

test("passBar does not judge a criterion where either arm has no value", () => {
  const none = { success: null, tokens: null, exploration: null, rounds: null, fixes: null };
  assert.deepEqual(passBar(pair({ ...none, success: 0.1 }, { success: null })), []);
  assert.deepEqual(passBar(pair({}, none)), []);
});

test("passBar: when the holdout has no extra review rounds, memory must have none either", () => {
  assert.deepEqual(passBar(pair({ rounds: 1 }, { rounds: 1 })), []);
  assert.equal(passBar(pair({ rounds: 1.1 }, { rounds: 1 })).length, 1);
});

// A repo with `perArm` merged stories in each arm; memory ones are clean and cheap unless `bad` is set.
function offRepo(perArm: { memory: number; holdout: number }, bad: boolean) {
  const root = mkdtempSync(join(tmpdir(), "auto-off-"));
  const stories: StoryInput[] = [];
  for (const which of ["memory", "holdout"] as const)
    for (let i = 0; i < perArm[which]; i++) {
      const worse = bad && which === "memory";
      stories.push(story(`${which}${i}`, { memory_arm: which, review_rounds: worse ? 3 : 0, fix_attempts: 0 }));
    }
  let reads = 0;
  const source = { stories: () => stories, telemetry: async () => {
    reads++;
    return [] as TelemetryRow[];
  } };
  return { root, source, reads: () => reads };
}
const offPath = (root: string) => join(root, ".harness", "memory", "auto-off.json");

test("checkAutoOff stays on with 11 in one arm, and writes nothing", async () => {
  const { root, source } = offRepo({ memory: 11, holdout: 12 }, true);
  assert.equal(await checkAutoOff(root, source), null);
  assert.equal(existsSync(offPath(root)), false);
});

test("checkAutoOff stays on with 11 in the holdout arm, without reading telemetry", async () => {
  const { root, source, reads } = offRepo({ memory: 12, holdout: 11 }, true);
  assert.equal(await checkAutoOff(root, source), null);
  assert.equal(existsSync(offPath(root)), false);
  assert.equal(reads(), 0);
});

test("checkAutoOff writes auto-off.json and returns it when 12 + 12 miss the bar", async () => {
  const { root, source } = offRepo({ memory: 12, holdout: 12 }, true);
  const off = await checkAutoOff(root, source, () => new Date("2026-12-29T00:00:00Z"));
  assert.ok(off);
  assert.equal(off.at, "2026-12-29T00:00:00.000Z");
  assert.equal(off.missed.length, 2);
  assert.match(off.missed[0], /success/i);
  assert.match(off.missed[1], /review rounds/i);
  assert.equal(off.memory.n, 12);
  assert.deepEqual(readMemoryOff(root), off);
});

test("checkAutoOff returns an existing record without reading telemetry", async () => {
  const first = offRepo({ memory: 12, holdout: 12 }, true);
  const off = await checkAutoOff(first.root, first.source);
  const again = { stories: () => assert.fail("read stories"), telemetry: () => assert.fail("read telemetry") };
  assert.deepEqual(await checkAutoOff(first.root, again as never), off);
});

test("checkAutoOff writes nothing when the bar passes", async () => {
  const { root, source } = offRepo({ memory: 12, holdout: 12 }, false);
  assert.equal(await checkAutoOff(root, source), null);
  assert.equal(existsSync(offPath(root)), false);
});

test("readMemoryOff is null when there is no record", () => {
  assert.equal(readMemoryOff(mkdtempSync(join(tmpdir(), "auto-off-"))), null);
});

test("readHoldout attaches the repo's off record, or null", async () => {
  const bad = offRepo({ memory: 12, holdout: 12 }, true);
  await checkAutoOff(bad.root, bad.source);
  const good = offRepo({ memory: 2, holdout: 2 }, false);
  const source = { stories: (repo: string) => (repo === bad.root ? bad.source.stories() : good.source.stories()), telemetry: async () => [] };
  const { repos } = await readHoldout([bad.root, good.root], source);
  assert.ok(repos[0].off);
  assert.equal(repos[1].off, null);
});

test("readHoldout keeps a repo's block when its off file is corrupt", async () => {
  const repo = offRepo({ memory: 2, holdout: 2 }, false);
  mkdirSync(join(repo.root, ".harness", "memory"), { recursive: true });
  writeFileSync(offPath(repo.root), "{not json");
  const { repos } = await readHoldout([repo.root], { stories: () => repo.source.stories(), telemetry: async () => [] });
  assert.equal(repos.length, 1);
  assert.equal(repos[0].off, null);
});

// SC-1 to SC-3 over `n` stories per arm. Each story costs `cost` USD; the memory arm's `memoryExtra` stories carry
// one review round and the holdout's `holdoutExtra` stories carry one, so the arms differ only where asked.
function armed(n: number, spec: { memoryCost: number; holdoutCost: number; memoryExtra: number; holdoutExtra: number; holdoutN?: number }) {
  const stories: StoryInput[] = [];
  const rows: TelemetryRow[] = [];
  const add = (arm: "memory" | "holdout", count: number, cost: number, extra: number) => {
    for (let i = 0; i < count; i++) {
      const id = `${arm}-${i}`;
      stories.push(story(id, { memory_arm: arm, review_rounds: i < extra ? 1 : 0, fix_attempts: 0 }));
      rows.push({ ...turn(id, `${arm}-agent-${i}`, 10), turnCostUsd: cost });
    }
  };
  add("memory", n, spec.memoryCost, spec.memoryExtra);
  add("holdout", spec.holdoutN ?? n, spec.holdoutCost, spec.holdoutExtra);
  return { stories, rows };
}

test("scReport meets SC-1 to SC-3 when memory is 30% cheaper with fewer extra rounds and equal success", () => {
  // Arrange: 12 each; memory costs 0.70 vs 1.00; extra rounds 3 of 12 vs 6 of 12 (a 50% drop).
  const { stories, rows } = armed(12, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });

  // Act
  const report = scReport(stories, rows, []);

  // Assert
  assert.deepEqual(report.n, { memory: 12, holdout: 12 });
  assert.deepEqual(report.sc1, { memory: 0.7, holdout: 1, verdict: "met" });
  assert.deepEqual(report.sc2, { memory: 0.25, holdout: 0.5, verdict: "met" });
  assert.equal(report.sc3.verdict, "met");
});

test("scReport misses SC-1 or SC-2 on its own when only that one falls short", () => {
  // Cost only 20% lower: SC-1 missed, SC-2 and SC-3 still met.
  const dear = armed(12, { memoryCost: 0.8, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  const cost = scReport(dear.stories, dear.rows, []);
  assert.deepEqual([cost.sc1.verdict, cost.sc2.verdict, cost.sc3.verdict], ["missed", "met", "met"]);
  // Extra rounds only a sixth lower (5 vs 6 of 12): SC-2 missed; memory still succeeds more often, so SC-3 is met.
  const slow = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 5, holdoutExtra: 6 });
  const rounds = scReport(slow.stories, slow.rows, []);
  assert.deepEqual([rounds.sc1.verdict, rounds.sc2.verdict, rounds.sc3.verdict], ["met", "missed", "met"]);
});

test("scReport misses SC-3 when memory succeeds less often than holdout", () => {
  // Memory has 8 extra rounds of 12 (success 4/12), holdout 6 of 12 (success 6/12).
  const { stories, rows } = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 8, holdoutExtra: 6 });
  const report = scReport(stories, rows, []);
  assert.equal(report.sc3.verdict, "missed");
  assert.equal(report.sc2.verdict, "missed");
});

test("scReport SC-2: a holdout with no extra rounds needs memory to have none too", () => {
  const clean = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 0, holdoutExtra: 0 });
  assert.equal(scReport(clean.stories, clean.rows, []).sc2.verdict, "met");
  const some = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 1, holdoutExtra: 0 });
  assert.equal(scReport(some.stories, some.rows, []).sc2.verdict, "missed");
});

test("scReport reads not enough data yet for every criterion while the holdout has 11", () => {
  const { stories, rows } = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 0, holdoutExtra: 6, holdoutN: 11 });
  const report = scReport(stories, rows, []);
  assert.deepEqual(report.n, { memory: 12, holdout: 11 });
  for (const sc of [report.sc1, report.sc2, report.sc3, report.sc4]) assert.equal(sc.verdict, "not enough data yet");
});

test("scReport reads not enough data yet when an arm has no telemetry cost", () => {
  const { stories } = armed(12, { memoryCost: 0.5, holdoutCost: 1, memoryExtra: 0, holdoutExtra: 6 });
  const report = scReport(stories, [], []);
  assert.deepEqual([report.sc1.memory, report.sc1.holdout, report.sc1.verdict], [null, null, "not enough data yet"]);
  assert.notEqual(report.sc2.verdict, "not enough data yet");
});

test("scReport on a repo with only memory stories has holdout n 0 and judges nothing", () => {
  const stories = [story("S1", { memory_arm: "memory" }), story("S2", { memory_arm: "memory" })];
  const report = scReport(stories, [], []);
  assert.deepEqual(report.n, { memory: 2, holdout: 0 });
  for (const sc of [report.sc1, report.sc2, report.sc3, report.sc4]) assert.equal(sc.verdict, "not enough data yet");
});

const line = (storyId: string | null, extra: Partial<ActivityEntry> = {}, initiative = "demo"): ActivityEntry => ({
  at: "2026-12-01T00:00:00Z",
  who: "loop",
  text: "x",
  story: storyId,
  initiative,
  ...extra,
});

test("scReport SC-4: the memory share of stories with no human line meets 90%, and exceptions are counted apart", () => {
  // Arrange: 12 per arm. Memory has one human story, which also has an alert (an exception). Holdout has two human
  // stories: one by `who`, one by `by`, neither with an alert. Lines for another initiative, another story and no story don't count.
  const { stories, rows } = armed(12, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  const entries = [
    line("memory-0", { who: "you" }),
    line("memory-0", { kind: "alert" }),
    line("holdout-0", { who: "you" }),
    line("holdout-1", { by: "you" }),
    line("memory-5", { who: "you" }, "other"),
    line("memory-6", { kind: "alert" }),
    line(null, { who: "you" }),
    line("unknown", { who: "you" }),
  ];

  // Act
  const report = scReport(stories, rows, entries);

  // Assert
  assert.equal(report.sc4.memory, 11 / 12);
  assert.equal(report.sc4.holdout, 10 / 12);
  assert.equal(report.sc4.verdict, "met");
  assert.deepEqual(report.sc4.outside, { memory: 0, holdout: 2 });
});

test("scReport SC-4 misses below 90% and counts a human story with no alert as outside an exception", () => {
  const { stories, rows } = armed(12, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  const entries = [line("memory-0", { who: "you" }), line("memory-0", { kind: "alert" }), line("memory-1", { who: "you" })];
  const report = scReport(stories, rows, entries);
  assert.equal(report.sc4.memory, 10 / 12);
  assert.equal(report.sc4.holdout, 1);
  assert.equal(report.sc4.verdict, "missed");
  assert.deepEqual(report.sc4.outside, { memory: 1, holdout: 0 });
});

test("scReport SC-1 boundary: memory at exactly 70% of the holdout cost is met, just above is missed", () => {
  const at = armed(12, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  const above = armed(12, { memoryCost: 0.71, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  assert.equal(scReport(at.stories, at.rows, []).sc1.verdict, "met");
  assert.equal(scReport(above.stories, above.rows, []).sc1.verdict, "missed");
});

test("scReport SC-4 boundary: exactly 90% with no human is met, one human story fewer is missed", () => {
  // Arrange: 20 per arm; 2 human memory stories is 90%, 3 is 85%.
  const { stories, rows } = armed(20, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });
  const two = [line("memory-0", { who: "you" }), line("memory-1", { who: "you" })];
  const three = [...two, line("memory-2", { who: "you" })];
  assert.equal(scReport(stories, rows, two).sc4.verdict, "met");
  assert.equal(scReport(stories, rows, three).sc4.verdict, "missed");
});

const withProvider = (row: TelemetryRow, provider: string): TelemetryRow => ({ ...row, provider });

test("storyProvider is the provider with the most turn rows, without the model", () => {
  // Arrange: two claude rows (one with a model), one antigravity review row: the main provider wins.
  const rows = [
    withProvider(turn("S1", "a", 1), "claude"),
    withProvider(turn("S1", "b", 1), "claude/opus"),
    withProvider(turn("S1", "c", 1), "antigravity"),
    withProvider(turn("S2", "d", 1), "antigravity"),
  ];

  // Act / Assert
  assert.equal(storyProvider(story("S1", {}), rows), "claude");
});

test("storyProvider breaks a tie by taking the alphabetically first provider", () => {
  // Arrange: one claude and one antigravity turn row.
  const rows = [withProvider(turn("S1", "a", 1), "claude"), withProvider(turn("S1", "b", 1), "antigravity")];

  // Act / Assert
  assert.equal(storyProvider(story("S1", {}), rows), "antigravity");
});

test("storyProvider ignores step.end rows with no provider and gives unknown with no rows", () => {
  // Arrange: two provider-less step.end rows and one antigravity turn row.
  const stepEnd: TelemetryRow = { ...withProvider(turn("S1", "a", 1), ""), event: "step.end" };
  const rows = [stepEnd, stepEnd, withProvider(turn("S1", "b", 1), "antigravity")];

  // Act / Assert
  assert.equal(storyProvider(story("S1", {}), rows), "antigravity");
  assert.equal(storyProvider(story("S1", {}), [stepEnd]), "unknown");
  assert.equal(storyProvider(story("S9", {}), rows), "unknown");
});

// `armed` stories and rows, re-labelled: each story's turn rows are run by `provider`.
const byProvider = (provider: string, spec: Parameters<typeof armed>[1], prefix: string) => {
  const { stories, rows } = armed(12, spec);
  const rename = (id: string) => `${prefix}${id}`;
  return {
    stories: stories.map((s) => story(rename(s.id), Object.fromEntries(Object.entries(frontmatter(s.text)).filter(([k]) => k !== "status")) as Record<string, string>)),
    rows: rows.map((row) => withProvider({ ...row, story: rename(row.story ?? "") }, provider)),
  };
};

test("scByProvider judges each provider on its own n and verdict", () => {
  // Arrange: claude meets SC-1 (0.70 vs 1.00), antigravity misses it (0.90 vs 1.00), 12 per arm each, one repo.
  const claude = byProvider("claude", { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 }, "c-");
  const anti = byProvider("antigravity", { memoryCost: 0.9, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 }, "a-");

  // Act
  const groups = scByProvider([...claude.stories, ...anti.stories], [...claude.rows, ...anti.rows], []);

  // Assert
  assert.deepEqual(groups.map((g) => g.provider), ["antigravity", "claude"]);
  assert.deepEqual(groups.map((g) => g.n), [{ memory: 12, holdout: 12 }, { memory: 12, holdout: 12 }]);
  assert.deepEqual(groups.map((g) => g.sc1.verdict), ["missed", "met"]);
});

test("scByProvider puts a story with no turn rows in unknown only, last", () => {
  // Arrange: twelve claude stories per arm plus one story nothing ran.
  const claude = byProvider("claude", { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 }, "c-");
  const lone = story("lone", { memory_arm: "memory" });

  // Act
  const groups = scByProvider([lone, ...claude.stories], claude.rows, []);

  // Assert
  assert.deepEqual(groups.map((g) => g.provider), ["claude", "unknown"]);
  assert.deepEqual(groups[1].n, { memory: 1, holdout: 0 });
  assert.deepEqual(groups[0].n, { memory: 12, holdout: 12 });
});

test("scByProvider on one provider gives one group equal to scReport", () => {
  // Arrange
  const { stories, rows } = armed(12, { memoryCost: 0.7, holdoutCost: 1, memoryExtra: 3, holdoutExtra: 6 });

  // Act
  const { provider, ...report } = scByProvider(stories, rows, [])[0];

  // Assert
  assert.equal(provider, "cursor");
  assert.deepEqual(report, scReport(stories, rows, []));
});

test("scByProvider on no stories gives one empty unknown group", () => {
  // Act
  const empty = scByProvider([], [], []);

  // Assert
  assert.deepEqual(empty.map((g) => [g.provider, g.n]), [["unknown", { memory: 0, holdout: 0 }]]);
});
