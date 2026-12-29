import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CoverageSnapshot } from "../shared/control-room";
import type { coverageFile } from "../shared/coverage-page";
import { serveCoverage, readCoverageSnapshot, rerunTarget, resolveCoverage, snapshotSummary, writeCoverageSnapshot } from "./coverage-snapshot";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/coverage/${name}`, import.meta.url), "utf8");
const shop = fixture("src/shop.ts");
const runGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

// A temp repo (`main` base, `feature` with the given edits) and a temp initiative dir, both removed after the test.
function withStory(change: "code" | "docs", fn: (ctx: { dir: string; data: string; initiative: string; head: string }) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-snapshot-"));
    const data = join(dir, ".test-orchestrator");
    const initiative = join(dir, "initiative");
    mkdirSync(data, { recursive: true });
    try {
      runGit(dir, "init", "-b", "main");
      for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) runGit(dir, "config", k, v);
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "shop.ts"), shop);
      writeFileSync(join(dir, "README.md"), "# shop\n");
      writeFileSync(join(dir, ".gitignore"), ".test-orchestrator/\ninitiative/\n");
      runGit(dir, "add", ".");
      runGit(dir, "commit", "-m", "base");
      runGit(dir, "checkout", "-b", "feature");
      // Code: line 5 (in tested `total`) and line 14 (untested callback) change. Docs: only the README.
      if (change === "code") writeFileSync(join(dir, "src", "shop.ts"), shop.replace("0)", "1)").replace("Math.round(p * 100) / 100", "Math.floor(p * 100) / 100"));
      else writeFileSync(join(dir, "README.md"), "# shop\nmore\n");
      runGit(dir, "commit", "-am", "change");
      await fn({ dir, data, initiative, head: runGit(dir, "rev-parse", "HEAD").trim() });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const withMap = (data: string, history = true) => {
  writeFileSync(join(data, "test-map.json"), fixture("test-map.json"));
  if (history) {
    writeFileSync(join(data, "history.jsonl"), fixture("history.jsonl"));
    writeFileSync(join(data, "last-failures.json"), fixture("last-failures.json"));
  }
};

test("writeCoverageSnapshot records the story's changed code with lines, the head, the test count and the untested total", withStory("code", async ({ dir, data, initiative, head }) => {
  // Arrange: a map with history; total passed lately and its e2e test failed; the changed untested callback has no tests
  withMap(data);
  // Act
  await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "H8", checkout: dir, base: "main" });
  // Assert: the file lands at coverage/<storyId>.json with every field of the contract
  const path = join(initiative, "coverage", "H8.json");
  assert.ok(existsSync(path));
  const snap = JSON.parse(readFileSync(path, "utf8")) as CoverageSnapshot & { tests: unknown; untestedChanged: number };
  assert.equal(snap.version, 1);
  assert.equal(snap.storyId, "H8");
  assert.equal(snap.headSha, head);
  assert.equal(snap.base, "main");
  assert.ok(!Number.isNaN(Date.parse(snap.writtenAt)));
  assert.deepEqual(snap.map, { commit: "1111111111111111111111111111111111111111", builtAt: "2026-01-02T03:04:05.000Z" });
  assert.equal(snap.reason, null);
  // Assert: the changed code file carries lines; tests counts the two tests on changed `total`, one passed; one untested changed line
  assert.deepEqual(snap.files.map((f) => f.path), ["src/shop.ts"]);
  assert.ok(snap.files[0].lines!.some((l) => l.changed));
  assert.deepEqual(snap.tests, { passed: 1, total: 2 });
  assert.equal(snap.untestedChanged, 1);
}));

test("writeCoverageSnapshot for a story with no JS/TS changes lists code: false files and no lines", withStory("docs", async ({ dir, data, initiative }) => {
  // Arrange
  withMap(data);
  // Act
  const snap = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "H8", checkout: dir, base: "main" });
  // Assert: nothing to test, nothing untested
  assert.deepEqual(snap.files, [{ path: "README.md", code: false, pct: null, untestedChanged: 0 }]);
  assert.equal(snap.untestedChanged, 0);
  assert.equal(snap.tests, null);
  assert.deepEqual(readCoverageSnapshot(initiative, "H8"), snap);
}));

test("writeCoverageSnapshot puts a reader error in reason and still writes", withStory("code", async ({ dir, data, initiative }) => {
  // Arrange / Act / Assert: no map at all
  const noMap = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "A", checkout: dir, base: "main" });
  assert.equal(noMap.reason, "test map missing");
  assert.equal(noMap.map, null);
  assert.equal(noMap.tests, null);
  assert.deepEqual(noMap.files, []);
  // A map but a base git cannot resolve: the diff error is the reason
  withMap(data, false);
  const badBase = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "B", checkout: dir, base: "no-such-branch" });
  assert.match(badBase.reason ?? "", /git diff failed/);
  assert.ok(existsSync(join(initiative, "coverage", "B.json")));
  // Without history or failures no test has a status, so the count is unknown
  const noHistory = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "C", checkout: dir, base: "main" });
  assert.equal(noHistory.tests, null);
  assert.equal(noHistory.untestedChanged, 1);
}));

test("readCoverageSnapshot and snapshotSummary read it back; no snapshot reads as null", withStory("code", async ({ dir, data, initiative, head }) => {
  // Arrange
  assert.equal(readCoverageSnapshot(initiative, "H8"), null);
  withMap(data);
  const written = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "H8", checkout: dir, base: "main" });
  // Act / Assert: the round trip and the summary fields Landed reads
  assert.deepEqual(readCoverageSnapshot(initiative, "H8"), written);
  assert.deepEqual(snapshotSummary(written), { tests: { passed: 1, total: 2 }, untestedChanged: 1, reason: null, writtenAt: written.writtenAt, headSha: head });
  // A corrupt file reads as no snapshot
  writeFileSync(join(initiative, "coverage", "bad.json"), "{ nope");
  assert.equal(readCoverageSnapshot(initiative, "bad"), null);
}));

test("the snapshot stores and returns its granularity, function when the file has none", withStory("code", async ({ dir, data, initiative }) => {
  // Arrange: a map with block data
  const blockMap = { ...JSON.parse(fixture("test-map.json")), blocks: { "src/shop.ts": [[14, 14]] } };
  writeFileSync(join(data, "test-map.json"), JSON.stringify(blockMap));
  // Act
  const written = await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "B1", checkout: dir, base: "main" });
  // Assert: stored, read back, and served by resolveCoverage's snapshot path
  assert.equal(written.granularity, "block");
  assert.equal(readCoverageSnapshot(initiative, "B1")?.granularity, "block");
  // Assert: a file from before this field reads as function
  withMap(data);
  await writeCoverageSnapshot({ initiativeDir: initiative, storyId: "F1", checkout: dir, base: "main" });
  const path = join(initiative, "coverage", "F1.json");
  const { granularity: _drop, ...old } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify(old));
  assert.equal(readCoverageSnapshot(initiative, "F1")?.granularity, "function");
}));

// A repo with a story file (worktree and base in its frontmatter) under .harness/initiatives/<slug>/phases/p1/stories.
function storyIn(repo: string, worktree: string) {
  const stories = join(repo, ".harness", "initiatives", "init", "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "H8.md"), `---\nid: H8\nstatus: pr-open\nworktree: ${worktree}\nbase: main\n---\nBody\n`);
}

test("resolveCoverage picks the live worktree, then the snapshot, then says nothing was recorded; no story means the checkout", withStory("code", async ({ dir, data }) => {
  // Arrange: a map in the worktree, and a story whose worktree is this folder
  withMap(data);
  storyIn(dir, dir);
  const ask = (extra: Partial<Parameters<typeof resolveCoverage>[0]> = {}) => resolveCoverage({ repos: [dir], repo: dir, initiative: "init", story: "H8", ...extra });
  // Act / Assert: live worktree
  const live = await ask();
  assert.equal(live.source, "worktree");
  assert.deepEqual(live.files.map((f) => f.path), ["src/shop.ts"]);
  // The worktree goes away with a snapshot on disk: the stored view answers
  const initDir = join(dir, ".harness", "initiatives", "init");
  await writeCoverageSnapshot({ initiativeDir: initDir, storyId: "H8", checkout: dir, base: "main" });
  storyIn(dir, join(dir, "gone"));
  const stored = await ask();
  assert.equal(stored.source, "snapshot");
  assert.deepEqual(stored.files.map((f) => f.path), ["src/shop.ts"]);
  // Neither: the reason says so
  rmSync(join(initDir, "coverage"), { recursive: true });
  const none = await ask();
  assert.equal(none.reason, "No coverage was recorded for this story.");
  assert.deepEqual(none.files, []);
  // No story: the repo's own checkout, every file the map knows
  const checkout = await resolveCoverage({ repos: [dir], repo: dir });
  assert.equal(checkout.source, "checkout");
  assert.deepEqual(checkout.files.map((f) => f.path), ["src/shop.ts"]);
}));

test("resolveCoverage refuses a repo that is not listed, and with a path returns that file's lines but refuses ../ paths", withStory("code", async ({ dir, data }) => {
  // Arrange
  withMap(data);
  storyIn(dir, dir);
  // Act / Assert: an unlisted repo gets a reason and no files
  const refused = await resolveCoverage({ repos: [join(dir, "other")], repo: dir, initiative: "init", story: "H8" });
  assert.match(refused.reason ?? "", /not a known repo/i);
  assert.deepEqual(refused.files, []);
  // A path returns that file's lines
  const file = await resolveCoverage({ repos: [dir], repo: dir, initiative: "init", story: "H8", path: "src/shop.ts" });
  assert.equal(file.source, "worktree");
  assert.equal(file.files.length, 1);
  assert.equal(file.files[0].path, "src/shop.ts");
  assert.ok(file.files[0].lines!.length > 5);
  // A path outside the checkout is refused with a reason and no lines
  const escaped = await resolveCoverage({ repos: [dir], repo: dir, initiative: "init", story: "H8", path: "../../etc/passwd" });
  assert.equal(escaped.reason, "path is outside the checkout");
  assert.deepEqual(escaped.files, []);
}));

test("the file route marks a file stale after the map's commit", withStory("code", async ({ dir, data, head }) => {
  // Arrange: a map built at the base commit, before shop.ts changed on the feature branch
  withMap(data);
  storyIn(dir, dir);
  const mapAt = (commit: string) => writeFileSync(join(data, "test-map.json"), JSON.stringify({ ...JSON.parse(fixture("test-map.json")), commit }));
  const ask = () => resolveCoverage({ repos: [dir], repo: dir, initiative: "init", story: "H8", path: "src/shop.ts" });
  // Act / Assert: built at the base, the file changed after it
  mapAt(runGit(dir, "rev-parse", "main").trim());
  assert.equal((await ask()).files[0].stale, true);
  // Built at the head, nothing changed after it
  mapAt(head);
  assert.notEqual((await ask()).files[0].stale, true);
}));

test("a rerun is refused when the story's base is not a plain git ref", withStory("code", async ({ dir }) => {
  // Arrange: the base would carry shell metacharacters on Windows, where the rerun spawns through a shell
  storyIn(dir, dir);
  const storyFile = join(dir, ".harness", "initiatives", "init", "phases", "p1", "stories", "H8.md");
  const setBase = (base: string) => writeFileSync(storyFile, `---\nid: H8\nstatus: pr-open\nworktree: ${dir}\nbase: ${base}\n---\nBody\n`);
  const target = () => rerunTarget({ repos: [dir], repo: dir, initiative: "init", storyId: "H8" });
  // Act / Assert
  setBase("origin/main");
  assert.deepEqual(target(), { checkout: dir, base: "origin/main" });
  setBase("main & calc");
  assert.deepEqual(target(), { reason: "The story's base is not a plain git ref" });
}));

test("the file route reads half=1 so n and N stop on changed half-tested lines", withStory("code", async ({ dir, data }) => {
  // Arrange: a block map where the changed line 5 of `total` ran but a branch starting on it did not (half)
  storyIn(dir, dir);
  writeFileSync(join(data, "test-map.json"), JSON.stringify({ ...JSON.parse(fixture("test-map.json")), blocks: { "src/shop.ts": [[5, 6, 1]] } }));
  type Reply = ReturnType<typeof coverageFile>;
  const ask = (half: Record<string, string>) => serveCoverage({ repos: [dir], route: "file", params: { repo: dir, initiative: "init", story: "H8", path: "src/shop.ts", ...half } }) as Promise<Reply>;
  // Act
  const off = await ask({});
  const on = await ask({ half: "1" });
  // Assert: line 5 is a changed half line; the first stop is it only with the toggle on
  const five = off.cells.find((c) => c.n === 5)!;
  assert.deepEqual([five.gutter, five.changed], ["half", true]);
  assert.equal(off.jumps.start.next, 14);
  assert.equal(on.jumps.start.next, 5);
}));
