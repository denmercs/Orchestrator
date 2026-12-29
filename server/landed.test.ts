import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { CoverageSnapshot } from "../shared/control-room";
import { buildLanded, filterLanded, matchLanded, mergeNumstat, parseNumstat } from "./landed";
import type { LandedRow } from "../shared/control-room";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "landed-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function story(repo: string, initiative: string, phase: string, id: string, meta: Record<string, string>) {
  const stories = join(repo, ".harness", "initiatives", initiative, "phases", phase, "stories");
  mkdirSync(stories, { recursive: true });
  const head = Object.entries({ id, title: `Title of ${id}`, ...meta }).map(([k, v]) => `${k}: ${v}`).join("\n");
  writeFileSync(join(stories, `${id}.md`), `---\n${head}\n---\n\nBody\n`);
}

function snapshot(repo: string, initiative: string, id: string) {
  const coverage = join(repo, ".harness", "initiatives", initiative, "coverage");
  mkdirSync(coverage, { recursive: true });
  const s: CoverageSnapshot = {
    version: 1, storyId: id, writtenAt: "2026-02-01T00:00:00.000Z", headSha: "abc", base: null, map: null,
    reason: null, files: [], tests: { passed: 4, total: 5 }, untestedChanged: 3,
  };
  writeFileSync(join(coverage, `${id}.json`), JSON.stringify(s));
}

test("merged stories across phases and initiatives come back newest first with null where a value is missing", async () => {
  // Arrange: two repos' worth of initiatives (one repo, two initiatives), two phases, one open story
  const repo = join(dir, "repo");
  story(repo, "alpha", "1-first", "A1", { status: "merged", pr: "11", merged_at: "2026-01-01T00:00:00.000Z", merge_commit: "aaaa1111" });
  story(repo, "alpha", "2-second", "A2", { status: "merged", pr: "12", merged_at: "2026-01-03T00:00:00.000Z", merge_commit: "bbbb2222" });
  story(repo, "beta", "1-first", "B1", { status: "merged", pr: "13", merged_at: "2026-01-02T00:00:00.000Z" }); // no merge_commit
  story(repo, "beta", "1-first", "B2", { status: "pr-open", pr: "14" }); // not merged
  snapshot(repo, "alpha", "A2");
  const numstatCalls: string[] = [];
  const liveCalls: (string | null)[] = [];

  // Act
  const rows = await buildLanded({
    repos: [repo],
    numstat: async (_repo, commit) => {
      numstatCalls.push(commit);
      return [{ path: `src/${commit}.ts`, added: 1, removed: 0 }];
    },
    liveOf: async (_repo, commit) => {
      liveCalls.push(commit);
      return commit === "bbbb2222" ? "live" : "unknown";
    },
  });

  // Assert: newest merged_at first; the open story is absent
  assert.deepEqual(rows.map((r) => r.id), ["A2", "B1", "A1"]);
  const [a2, b1, a1] = rows;
  assert.equal(a2.phaseDir, "2-second");
  assert.equal(a2.initiative, "alpha");
  assert.equal(a2.pr, 12);
  assert.equal(a2.commit, "bbbb2222");
  assert.equal(a2.files, 1);
  assert.deepEqual(a2.paths, ["src/bbbb2222.ts"]);
  assert.deepEqual(a2.tests, { passed: 4, total: 5 });
  assert.equal(a2.untestedChangedLines, 3);
  assert.equal(a2.live, "live");
  // Missing merge_commit: commit, files and live are null/unknown, never guessed
  assert.equal(b1.commit, null);
  assert.equal(b1.files, null);
  assert.deepEqual(b1.paths, []);
  assert.equal(b1.live, "unknown");
  // No snapshot: tests and untested are null, not 0
  assert.equal(b1.tests, null);
  assert.equal(b1.untestedChangedLines, null);
  assert.equal(a1.tests, null);
  assert.equal(a1.live, "unknown");
  assert.deepEqual(numstatCalls.sort(), ["aaaa1111", "bbbb2222"]);
  assert.ok(!liveCalls.includes("") && liveCalls.length === 3);
});

test("two stories on one commit read the numstat once", async () => {
  const repo = join(dir, "repo");
  story(repo, "alpha", "1-first", "A1", { status: "merged", merged_at: "2026-01-01T00:00:00.000Z", merge_commit: "cccc3333" });
  story(repo, "alpha", "2-second", "A2", { status: "merged", merged_at: "2026-01-02T00:00:00.000Z", merge_commit: "cccc3333" });
  let calls = 0;
  const opts = { repos: [repo], numstat: async () => {
    calls++;
    return [];
  }, liveOf: async () => "unknown" as const };

  const rows = await buildLanded(opts);

  assert.equal(rows.length, 2);
  assert.equal(calls, 1);
});

test("mergeNumstat reads the real diff of a merge against its first parent", async () => {
  // Arrange: main with a.txt, a branch adding b.txt and a binary, merged with --no-ff
  const repo = join(dir, "git");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "a");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "b.txt"), "x\ny\n");
  writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 0, 255]));
  git("add", "."); git("commit", "-qm", "b");
  git("checkout", "-q", "main");
  writeFileSync(join(repo, "c.txt"), "other\n");
  git("add", "."); git("commit", "-qm", "c");
  git("merge", "-q", "--no-ff", "-m", "merge feature", "feature");
  const merge = git("rev-parse", "HEAD");

  // Act
  const files = await mergeNumstat(repo, merge);

  // Assert: only what the merge brought in (not c.txt); binary lines are null
  assert.deepEqual(files, [
    { path: "b.txt", added: 2, removed: 0 },
    { path: "bin.dat", added: null, removed: null },
  ]);
  assert.equal(await mergeNumstat(repo, "0000000000000000000000000000000000000000"), null);
});

const landedRow = (over: Partial<LandedRow>): LandedRow => ({
  repo: "/r", initiative: "i", phaseDir: "phase-1", id: "H7", title: "Show Landed stories in a page",
  pr: 355, mergedAt: "2026-02-01T00:00:00.000Z", commit: "abcdef1234567890", files: 1, paths: ["server/landed.ts"],
  tests: null, untestedChangedLines: null, live: "unknown", ...over,
});

test("matchLanded finds a row by id, PR, commit prefix, file path and title words", () => {
  // Arrange
  const row = landedRow({});
  const hit = (q: string) => matchLanded(row, row.paths, q);

  // Assert: each way of searching finds the row
  assert.equal(hit("h7"), true, "id, any case");
  assert.equal(hit("#355"), true, "PR with hash");
  assert.equal(hit("355"), true, "PR without hash");
  assert.equal(hit("abcd"), true, "commit prefix of 4 hex");
  assert.equal(hit("server/landed.ts"), true, "changed file path");
  assert.equal(hit("LANDED page"), true, "all title words, any case, any order");
  assert.equal(hit(""), true, "empty search keeps everything");

  // Assert: near misses do not match
  assert.equal(hit("#356"), false, "other PR");
  assert.equal(hit("abc"), false, "commit prefix under 4 chars");
  assert.equal(hit("abce"), false, "not a prefix of the commit");
  assert.equal(hit("landed nothing"), false, "one title word missing");
  assert.equal(hit("web/app.js"), false, "unchanged file");
});

test("filterLanded keeps one phase and applies the search", () => {
  // Arrange
  const a = landedRow({ id: "H1", phaseDir: "phase-1", pr: 1, commit: null, paths: [], title: "Alpha" });
  const b = landedRow({ id: "H2", phaseDir: "phase-2", pr: 2, commit: null, paths: [], title: "Alpha beta" });
  const c = landedRow({ id: "H3", phaseDir: "phase-2", pr: 3, commit: null, paths: [], title: "Gamma" });

  // Assert
  assert.deepEqual(filterLanded([a, b, c], { phase: "phase-2" }).map((r) => r.id), ["H2", "H3"]);
  assert.deepEqual(filterLanded([a, b, c], { phase: "phase-2", q: "alpha" }).map((r) => r.id), ["H2"]);
  assert.deepEqual(filterLanded([a, b, c], {}).map((r) => r.id), ["H1", "H2", "H3"]);
});

// A small seeded generator keeps the property runs repeatable without a library.
function rng(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s % n;
  };
}

test("property: a row always matches its own id, its PR as #n and n, and any 4+ char prefix of its commit", () => {
  const next = rng(7);
  const hex = "0123456789abcdef";
  for (let i = 0; i < 200; i++) {
    const commit = Array.from({ length: 7 + next(34) }, () => hex[next(16)]).join("");
    const id = `${"HVS"[next(3)]}${next(99)}`;
    const pr = 1 + next(5000);
    const row = { repo: "r", initiative: "i", phaseDir: "1", id, title: "Some title", pr, mergedAt: null, commit, files: null, paths: [], tests: null, untestedChangedLines: null, live: "unknown" } as LandedRow;
    const prefix = commit.slice(0, 4 + next(commit.length - 3));
    for (const q of [id, id.toLowerCase(), `#${pr}`, String(pr), prefix]) assert.ok(matchLanded(row, [], q), `${q} should match ${id} #${pr} ${commit}`);
  }
});

test("property: parseNumstat keeps every path (tabs included), reads '-' as null and never gives NaN", () => {
  const next = rng(11);
  for (let i = 0; i < 200; i++) {
    const added = next(4) === 0 ? "-" : String(next(500));
    const removed = added === "-" ? "-" : String(next(500));
    const path = Array.from({ length: 1 + next(3) }, (_, k) => `dir${k}${next(9)}/f.ts`).join("\t");
    const [row] = parseNumstat(`${added}\t${removed}\t${path}\n`);
    assert.equal(row.path, path);
    assert.equal(row.added, added === "-" ? null : Number(added));
    assert.ok(row.removed === null || !Number.isNaN(row.removed));
  }
});
