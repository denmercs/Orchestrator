import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { memoryArm } from "./holdout";
import { citationHash, formatCitation, noteId, type Memory, type Note, readMemory, writeNote } from "./memory";
import { ensureMemory, recordBrief, stepBrief, stepMemory } from "./step-memory";

function note(over: Partial<Note>): Note {
  return {
    slug: "x",
    type: "fact",
    steps: [],
    area: null,
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "active",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: {},
    body: "",
    ...over,
  };
}

// Files on "disk": a note's citation holds when its hash matches these lines.
const files: Record<string, string> = {
  "server/a.ts": "const a = 1;\nconst b = 2;",
  "shared/data.ts": "export const d = 1;",
};
const read = (path: string) => files[path] ?? null;
const cite = (path: string, from: number, to: number) => ({
  path,
  from,
  to,
  hash: citationHash(files[path].split("\n").slice(from - 1, to)),
});

const memory: Memory = {
  areas: [
    note({ type: "area", slug: "server-harness", globs: ["server/**"] }),
    note({ type: "area", slug: "shared-data", globs: ["shared/**"] }),
  ],
  notes: [
    note({ slug: "server-good", area: "server-harness", body: "\nServer fact.\n", citations: [cite("server/a.ts", 1, 2)] }),
    note({ slug: "server-vetoed", area: "server-harness", body: "\nVetoed fact.\n", extra: { vetoed: "yes" } }),
    note({ slug: "server-unverified", area: "server-harness", status: "unverified", body: "\nUnverified fact.\n" }),
    note({ slug: "shared-good", area: "shared-data", body: "\nShared fact.\n", citations: [cite("shared/data.ts", 1, 1)] }),
  ],
  backlinks: {},
  summary: "",
  errors: [],
};

const plan = "**Files:** `server/a.ts`";
const base = { memory, plan, storyText: "", diff: [] as string[], read };
const loadedOf = (r: { loaded: string[] }) => r.loaded.sort();

test("stepBrief: only eligible notes reach the lines", () => {
  const brief = stepBrief({ ...base, step: "review", diff: ["server/a.ts"] });
  assert.deepEqual(loadedOf(brief), ["areas/server-harness", "notes/server-good"]);
  const text = brief.lines.join("\n");
  assert.match(text, /Server fact\./);
  assert.doesNotMatch(text, /Vetoed fact|Unverified fact/);
});

test("stepBrief: plan matches areas by the story text, not paths", () => {
  const brief = stepBrief({ ...base, step: "plan", storyText: "Rework the shared-data loader", diff: ["server/a.ts"] });
  assert.deepEqual(loadedOf(brief), ["areas/shared-data", "notes/shared-good"]);
});

test("stepBrief: plan with no story-text match has no brief", () => {
  const brief = stepBrief({ ...base, step: "plan", storyText: "Nothing relevant here", diff: ["server/a.ts"] });
  assert.deepEqual(brief, { lines: [], loaded: [], flagged: [] });
});

test("stepBrief: review follows the diff paths", () => {
  const brief = stepBrief({ ...base, step: "review", diff: ["shared/data.ts"] });
  assert.deepEqual(loadedOf(brief), ["areas/shared-data", "notes/shared-good"]);
});

test("stepBrief: implement cycle 1 follows the plan paths and ignores the diff", () => {
  const brief = stepBrief({ ...base, step: "implement", cycle: 1, diff: ["shared/data.ts"] });
  assert.deepEqual(loadedOf(brief), ["areas/server-harness", "notes/server-good"]);
});

test("stepBrief: a note whose citation no longer holds is flagged and left out", () => {
  const stale = { ...memory, notes: [note({ slug: "server-stale", area: "server-harness", body: "\nStale.\n", citations: [{ ...cite("server/a.ts", 1, 2), hash: "deadbeef" }] })] };
  const brief = stepBrief({ ...base, memory: stale, step: "review", diff: ["server/a.ts"] });
  assert.deepEqual(brief.lines, []);
  assert.deepEqual(brief.flagged, [
    { note: noteId(stale.notes[0]), citation: formatCitation(stale.notes[0].citations[0]), reason: "moved" },
  ]);
});

function recordFixture() {
  const root = mkdtempSync(join(tmpdir(), "step-memory-"));
  const storyFile = join(root, "story.md");
  writeFileSync(storyFile, "---\nid: s1\ntitle: A story\ndepends_on: s0\n---\n\n# Body\n\nText.\n");
  return { root, storyFile };
}

test("recordBrief appends loaded ids to memory_loaded, deduped across calls", () => {
  const { root, storyFile } = recordFixture();
  recordBrief({ storyFile, root, story: "init/s1", loaded: ["a", "b"], flagged: [] });
  recordBrief({ storyFile, root, story: "init/s1", loaded: ["b", "c"], flagged: [] });
  const text = readFileSync(storyFile, "utf8");
  assert.equal(frontmatter(text).memory_loaded, "a, b, c");
  assert.equal(frontmatter(text).depends_on, "s0");
  assert.equal(frontmatter(text).title, "A story");
  assert.ok(text.endsWith("\n\n# Body\n\nText.\n"));
});

test("recordBrief writes nothing to the story file when nothing loaded", () => {
  const { root, storyFile } = recordFixture();
  const before = readFileSync(storyFile, "utf8");
  recordBrief({ storyFile, root, story: "init/s1", loaded: [], flagged: [] });
  assert.equal(readFileSync(storyFile, "utf8"), before);
});

test("recordBrief appends one flags.jsonl row per flag, and none without flags", () => {
  const { root, storyFile } = recordFixture();
  const flagsFile = join(root, ".harness", "memory", "flags.jsonl");
  recordBrief({ storyFile, root, story: "init/s1", loaded: [], flagged: [] });
  assert.equal(existsSync(flagsFile), false);
  recordBrief({ storyFile, root, story: "init/s1", loaded: [], flagged: [{ note: "n1", citation: "server/a.ts:1-2#abc", reason: "moved" }] });
  recordBrief({ storyFile, root, story: "init/s2", loaded: [], flagged: [{ note: "n2", citation: "server/b.ts:3-4#def", reason: "missing" }] });
  const rows = readFileSync(flagsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map(({ note, citation, story, reason }) => ({ note, citation, story, reason })),
    [
      { note: "n1", citation: "server/a.ts:1-2#abc", story: "init/s1", reason: "moved" },
      { note: "n2", citation: "server/b.ts:3-4#def", story: "init/s2", reason: "missing" },
    ],
  );
  assert.equal(typeof rows[0].at, "string");
});

// A repo root with (or without) a `.harness/memory/` folder, and a story file to record into.
function repo(withMemory: boolean) {
  const { root, storyFile } = recordFixture();
  if (withMemory) mkdirSync(join(root, ".harness", "memory"), { recursive: true });
  return { root, storyFile };
}
const noSeed = async () => {
  throw new Error("seed should not run");
};

test("ensureMemory does not seed when .harness/memory/ exists", async () => {
  const { root } = repo(true);
  let calls = 0;
  const result = await ensureMemory(root, async () => void calls++, new Map());
  assert.deepEqual(result, { warnings: [] });
  assert.equal(calls, 0);
});

test("ensureMemory seeds a missing memory once, shared by parallel callers, then frees the slot", async () => {
  const { root } = repo(false);
  const inflight = new Map<string, Promise<void>>();
  let calls = 0;
  const seed = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const results = await Promise.all([ensureMemory(root, seed, inflight), ensureMemory(root, seed, inflight)]);
  assert.deepEqual(results, [{ warnings: [] }, { warnings: [] }]);
  assert.equal(calls, 1);
  assert.equal(inflight.size, 0);
});

test("ensureMemory turns a seed failure into a warning for every caller and never throws", async () => {
  const { root } = repo(false);
  const inflight = new Map<string, Promise<void>>();
  const seed = async () => {
    throw new Error("boom");
  };
  const results = await Promise.all([ensureMemory(root, seed, inflight), ensureMemory(root, seed, inflight)]);
  assert.deepEqual(results, [{ warnings: ["memory seed failed: boom"] }, { warnings: ["memory seed failed: boom"] }]);
  assert.equal(inflight.size, 0);
});

function writeFixtureMemory(root: string) {
  writeNote(root, note({ type: "area", slug: "server-harness", globs: ["server/**"], body: "\nServer area.\n" }));
  writeNote(root, note({ slug: "server-good", area: "server-harness", body: "\nServer fact.\n" }));
}

const stepInput = (root: string, storyFile: string) => ({
  root,
  worktree: root,
  storyFile,
  story: "init/s1",
  step: "review",
  plan,
  storyText: "",
  base: "origin/main",
  inflight: new Map<string, Promise<void>>(),
  seed: noSeed,
  diffPaths: () => ["server/a.ts"],
  autoOff: async () => null,
  read,
});

test("stepMemory happy path: brief lines come back and the story gets memory_loaded", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  const result = await stepMemory(stepInput(root, storyFile));
  assert.deepEqual(result.warnings, []);
  assert.match(result.brief.join("\n"), /Server fact\./);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_loaded, "areas/server-harness, notes/server-good");
});

test("stepMemory: a seed that writes the memory gives the brief in the same call, with no warnings", async () => {
  // Arrange: no memory yet; the seed writes the fixture memory, like the analyzer on a first step.
  const { root, storyFile } = repo(false);
  const seed = async (r: string) => writeFixtureMemory(r);

  // Act
  const result = await stepMemory({ ...stepInput(root, storyFile), seed });

  // Assert
  assert.deepEqual(result.warnings, []);
  assert.match(result.brief.join("\n"), /Server fact\./);
});

test("stepMemory: a failing seed gives an empty brief and the seed warning", async () => {
  const { root, storyFile } = repo(false);
  const seed = async () => {
    throw new Error("no budget");
  };
  const result = await stepMemory({ ...stepInput(root, storyFile), seed });
  assert.deepEqual(result, { brief: [], warnings: ["memory seed failed: no budget"] });
});

test("stepMemory: a failing diff, memory read or record each gives an empty brief and names the stage", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  const fail = (stage: string) => () => {
    throw new Error(`${stage} broke`);
  };
  const diff = await stepMemory({ ...stepInput(root, storyFile), diffPaths: fail("diff") });
  assert.deepEqual(diff, { brief: [], warnings: ["memory diff failed: diff broke"] });
  const load = await stepMemory({ ...stepInput(root, storyFile), loadMemory: fail("read") });
  assert.deepEqual(load, { brief: [], warnings: ["memory read failed: read broke"] });
  // The story file is a directory, so writing memory_loaded throws.
  const record = await stepMemory({ ...stepInput(root, root) });
  assert.deepEqual(record.brief, []);
  // The arm write fails on the same file (a warning only); the record failure is the one that empties the brief.
  assert.equal(record.warnings.length, 2);
  assert.match(record.warnings[0], /^memory arm failed: /);
  assert.match(record.warnings[1], /^memory record failed: /);
});

test("stepMemory: a plan step skips the diff", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  const result = await stepMemory({ ...stepInput(root, storyFile), step: "plan", storyText: "server-harness work", diffPaths: () => { throw new Error("diff ran"); } });
  assert.deepEqual(result.warnings, []);
  assert.match(result.brief.join("\n"), /Server fact\./);
});

test("recordBrief overwrites memory_step_loaded with this step's ids and clears it on an empty brief", () => {
  const { root, storyFile } = recordFixture();
  recordBrief({ storyFile, root, story: "init/s1", loaded: ["a", "b"], flagged: [] });
  recordBrief({ storyFile, root, story: "init/s1", loaded: ["c"], flagged: [] });
  let fields = frontmatter(readFileSync(storyFile, "utf8"));
  // The step field is replaced; memory_loaded stays the union across steps.
  assert.equal(fields.memory_step_loaded, "c");
  assert.equal(fields.memory_loaded, "a, b, c");
  recordBrief({ storyFile, root, story: "init/s1", loaded: [], flagged: [] });
  fields = frontmatter(readFileSync(storyFile, "utf8"));
  assert.ok(!fields.memory_step_loaded);
  assert.equal(fields.memory_loaded, "a, b, c");
});

const neverCalled = (what: string) => () => {
  throw new Error(`${what} ran`);
};

test("stepMemory: a holdout story gets no brief and never seeds, reads memory or diffs", async () => {
  // Arrange: no memory yet, so a non-holdout story would seed; the story file says holdout.
  const { root, storyFile } = repo(false);
  writeFrontmatter(storyFile, { memory_arm: "holdout" });
  let seeded = 0;

  // Act
  const result = await stepMemory({
    ...stepInput(root, storyFile),
    seed: async () => void seeded++,
    loadMemory: neverCalled("loadMemory"),
    diffPaths: neverCalled("diffPaths"),
  });

  // Assert: empty result, nothing seeded, no memory_loaded written, arm kept.
  assert.deepEqual(result, { brief: [], warnings: [] });
  assert.equal(seeded, 0);
  assert.equal(existsSync(join(root, ".harness", "memory")), false);
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.memory_arm, "holdout");
  assert.equal(meta.memory_loaded, undefined);
});

test("stepMemory: a memory story records its arm and still gets the brief", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  writeFrontmatter(storyFile, { memory_arm: "memory" });
  const result = await stepMemory(stepInput(root, storyFile));
  assert.deepEqual(result.warnings, []);
  assert.match(result.brief.join("\n"), /Server fact\./);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_arm, "memory");
});

test("stepMemory: a story with no arm gets one written from its key", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  await stepMemory(stepInput(root, storyFile));
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_arm, memoryArm("init/s1"));
});

test("stepMemory: an arm that can't be written only warns, and the computed arm is used", async () => {
  // Arrange: the story file is a directory, so reading and writing the arm fail. One key per arm.
  const { root } = repo(false);
  writeFixtureMemory(root);
  const key = (arm: string) => Array.from({ length: 50 }, (_, i) => `init/s${i}`).find((k) => memoryArm(k) === arm)!;

  // Act
  const held = await stepMemory({ ...stepInput(root, root), story: key("holdout"), loadMemory: neverCalled("loadMemory") });
  const kept = await stepMemory({ ...stepInput(root, root), story: key("memory") });

  // Assert: a held-out key still skips memory; a memory key goes on to the brief.
  assert.equal(held.brief.length, 0);
  assert.equal(held.warnings.length, 1);
  assert.match(held.warnings[0], /^memory arm failed: /);
  assert.match(kept.warnings[0], /^memory arm failed: /);
  assert.match(kept.warnings[1], /^memory record failed: /);
});

test("stepMemory: a readable but unwritable story that loaded notes stays in the memory arm", async () => {
  // Arrange: memory_loaded set, a key that hashes to holdout, and a story file that can't be written.
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  const heldKey = Array.from({ length: 50 }, (_, i) => `init/s${i}`).find((k) => memoryArm(k) === "holdout")!;
  writeFrontmatter(storyFile, { memory_loaded: "abc" });
  chmodSync(storyFile, 0o444);

  // Act
  let loads = 0;
  const loadMemory = (dir: string) => {
    loads++;
    return readMemory(dir);
  };
  const result = await stepMemory({ ...stepInput(root, storyFile), story: heldKey, loadMemory });
  chmodSync(storyFile, 0o644);

  // Assert: the memory pass ran (not skipped as holdout); the failed write is only a warning.
  assert.equal(loads, 1);
  assert.match(result.warnings[0], /^memory arm failed: /);
});

const offRecord = { at: "2026-12-29T00:00:00.000Z", memory: { n: 12, success: 1, tokens: 1, exploration: 1, rounds: 1, fixes: 0 }, holdout: { n: 12, success: 1, tokens: 1, exploration: 1, rounds: 1, fixes: 0 }, missed: ["More CI fixes with memory"] };

test("stepMemory: a repo that is off gets an empty brief, no arm written, and nothing seeded or read", async () => {
  const { root, storyFile } = repo(false);
  let seeded = 0;
  const result = await stepMemory({
    ...stepInput(root, storyFile),
    autoOff: async () => offRecord,
    seed: async () => void seeded++,
    loadMemory: neverCalled("loadMemory"),
  });
  assert.deepEqual(result, { brief: [], warnings: [] });
  assert.equal(seeded, 0);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_arm, undefined);
});

test("stepMemory: an off-check that throws warns, and memory still runs", async () => {
  const { root, storyFile } = repo(false);
  writeFixtureMemory(root);
  const result = await stepMemory({
    ...stepInput(root, storyFile),
    autoOff: async () => {
      throw new Error("bad json");
    },
  });
  assert.deepEqual(result.warnings, ["memory auto-off check failed: bad json"]);
  assert.ok(frontmatter(readFileSync(storyFile, "utf8")).memory_arm);
});

// A correction note on server-harness, written into a repo whose story text names that area.
function writeCorrection(root: string) {
  writeNote(root, note({ type: "area", slug: "server-harness", globs: ["server/**"], body: "\nServer area.\n" }));
  writeNote(root, note({ type: "correction", category: "testing", slug: "mock-clock", area: "server-harness", count: 3, body: "\nMock the clock in loop tests.\n" }));
}
const planInput = (root: string, storyFile: string) => ({ ...stepInput(root, storyFile), step: "plan", storyText: "Rework the server-harness loader" });
const CORRECTION = "corrections/testing/mock-clock";

test("Known mistakes: a Plan step with a matching correction returns its line and records loaded_corrections as a union", async () => {
  // Arrange: a story that already loaded another correction on an earlier run.
  const { root, storyFile } = repo(false);
  writeCorrection(root);
  writeFrontmatter(storyFile, { loaded_corrections: "corrections/testing/older" });

  // Act
  const result = await stepMemory(planInput(root, storyFile));

  // Assert
  assert.deepEqual(result.mistakes, ["Mock the clock in loop tests. (×3)"]);
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.loaded_corrections, `corrections/testing/older, ${CORRECTION}`);
  assert.equal(meta.held_corrections, undefined);
});

test("Known mistakes: a holdout story gets no mistakes and records held_corrections without seeding", async () => {
  // Arrange: holdout arm, memory already on disk; seeding must never run.
  const { root, storyFile } = repo(false);
  writeCorrection(root);
  writeFrontmatter(storyFile, { memory_arm: "holdout" });

  // Act
  const result = await stepMemory({ ...planInput(root, storyFile), seed: noSeed });

  // Assert: nothing reaches the prompt; the match is only recorded.
  assert.deepEqual(result, { brief: [], warnings: [] });
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.held_corrections, CORRECTION);
  assert.equal(meta.loaded_corrections, undefined);
  assert.equal(meta.memory_loaded, undefined);
});

test("Known mistakes: a repo that switched them off gets none and records neither field, in either arm", async () => {
  // Arrange: a matching correction on disk, so only the switch can explain the absence.
  const { root, storyFile } = repo(false);
  writeCorrection(root);

  // Act: memory arm, then the same story in the holdout arm.
  const memoryArmResult = await stepMemory({ ...planInput(root, storyFile), knownMistakes: false });
  const armAfterFirst = frontmatter(readFileSync(storyFile, "utf8")).memory_arm;
  writeFrontmatter(storyFile, { memory_arm: "holdout" });
  await stepMemory({ ...planInput(root, storyFile), knownMistakes: false });

  // Assert: the story still gets its arm; only the mistakes pass is off.
  assert.equal(memoryArmResult.mistakes, undefined);
  assert.equal(armAfterFirst, "memory");
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.memory_arm, "holdout");
  assert.equal(meta.loaded_corrections, undefined);
  assert.equal(meta.held_corrections, undefined);
});

test("Known mistakes: a Plan story that matches no correction gets none and records neither field", async () => {
  // Arrange: a correction on disk that the story text does not name.
  const { root, storyFile } = repo(false);
  writeCorrection(root);

  // Act
  const result = await stepMemory({ ...planInput(root, storyFile), storyText: "Nothing relevant here" });

  // Assert: the story is still assigned its arm.
  assert.equal(result.mistakes, undefined);
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.memory_arm, "memory");
  assert.equal(meta.loaded_corrections, undefined);
  assert.equal(meta.held_corrections, undefined);
});

test("Known mistakes: a non-plan step never gets them, even with a matching correction", async () => {
  const { root, storyFile } = repo(false);
  writeCorrection(root);
  const result = await stepMemory({ ...planInput(root, storyFile), step: "implement", cycle: 1 });
  assert.equal(result.mistakes, undefined);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).loaded_corrections, undefined);
});

test("Known mistakes: a failed memory read gives none and records nothing", async () => {
  const { root, storyFile } = repo(false);
  writeCorrection(root);
  const result = await stepMemory({ ...planInput(root, storyFile), loadMemory: neverCalled("read") });
  assert.equal(result.mistakes, undefined);
  assert.deepEqual(result.warnings, ["memory read failed: read ran"]);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).loaded_corrections, undefined);
});
