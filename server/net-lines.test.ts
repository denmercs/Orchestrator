import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { frontmatter, readStoryFiles } from "./harness-layout";
import { mergedDiff } from "./memory-upkeep";
import { countsAsSource, netLinesOf, recordNetLines } from "./net-lines";

test("tests, fixtures, docs and lockfiles do not count as source", () => {
  // Arrange + Act + Assert: source paths count, everything else does not
  for (const path of ["server/a.ts", "web/src/App.tsx", "scripts/run.mjs", "skills/x/scripts/count.mjs"]) assert.equal(countsAsSource(path), true, path);
  for (const path of ["server/a.test.ts", "web/a.spec.tsx", "test-support/fake.ts", "server/fixtures/coverage/src/shop.ts", "README.md", "docs/context/loop.md", ".harness/state.md", "notes.txt", "package-lock.json", "web/yarn.lock", "Cargo.lock", "tests/helpers.ts", "test/a.ts", "web/__snapshots__/a.snap", "npm-shrinkwrap.json", "bun.lockb", "dist/index.js", "web/app.min.js", "web/app.js.map"]) {
    assert.equal(countsAsSource(path), false, path);
  }
});

test("netLinesOf adds source rows, subtracts removals, and skips binary and excluded rows", () => {
  // Arrange: source +10 -3, a second source +2 -9, a test, a doc, a lockfile and a binary row
  const numstat = ["10\t3\tserver/a.ts", "2\t9\tserver/b.ts", "50\t0\tserver/a.test.ts", "30\t1\tdocs/x.md", "400\t200\tpackage-lock.json", "-\t-\tweb/logo.png"].join("\n");

  // Act + Assert: (10 - 3) + (2 - 9) = 0; a net removal goes negative
  assert.equal(netLinesOf(numstat), 0);
  assert.equal(netLinesOf("1\t8\tserver/a.ts\n"), -7);
  assert.equal(netLinesOf(""), 0);
});

// A fixture repo: main holds a.ts (3 lines) and old.ts (5 lines); the story adds source, a test, a doc and a lockfile
// and deletes old.ts, then merges --no-ff. The story file lives in the repo's temp dir with the checkout as its worktree.
function mergedStory() {
  const dir = mkdtempSync(join(tmpdir(), "net-lines-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "server"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const put = (file: string, lines: number) => writeFileSync(join(repo, file), "x\n".repeat(lines));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  put("server/a.ts", 3);
  put("server/old.ts", 5);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "story");
  put("server/a.ts", 13); // +10 source
  put("server/a.test.ts", 40); // test: not counted
  put("README.md", 20); // doc: not counted
  put("package-lock.json", 300); // lockfile: not counted
  git("rm", "-q", "server/old.ts"); // -5 source
  git("add", ".");
  git("commit", "-q", "-m", "story");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge story", "story");
  const mergeCommit = git("rev-parse", "HEAD");
  git("checkout", "-q", "story");
  mkdirSync(join(dir, "stories"));
  const path = join(dir, "stories", "01-story.md");
  const story = (worktree: string | null) => {
    writeFileSync(path, `---\nid: S1\ntitle: Demo\nstatus: merged\n${worktree ? `worktree: ${worktree}\n` : ""}base: main\n---\n\n## Goal\n`, "utf8");
    return readStoryFiles(dir)[0];
  };
  return { repo, git, mergeCommit, path, story, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("mergedDiff returns the merge commit's numstat when the base already holds the story", () => {
  // Arrange
  const m = mergedStory();
  try {
    // Act
    const numstat = mergedDiff(m.repo, "main", m.mergeCommit, ["--numstat", "--no-renames"]);

    // Assert: tab-separated rows for every changed file, not a patch
    assert.match(numstat, /^10\t0\tserver\/a\.ts$/m);
    assert.match(numstat, /^0\t5\tserver\/old\.ts$/m);
    assert.doesNotMatch(numstat, /^diff --git/m);
  } finally {
    m.done();
  }
});

test("recordNetLines writes net_lines as source added minus source removed, ignoring tests, docs and lockfiles", () => {
  // Arrange
  const m = mergedStory();
  try {
    // Act
    recordNetLines(m.story(m.repo), m.mergeCommit);

    // Assert: +10 - 5 = 5, though the story also added 360 lines of test, doc and lockfile
    assert.equal(frontmatter(readFileSync(m.path, "utf8")).net_lines, "5");
  } finally {
    m.done();
  }
});

test("a story with no checkout, or a git failure, gets no net_lines and does not throw", (t) => {
  // Arrange
  const m = mergedStory();
  t.mock.method(console, "warn", () => undefined);
  try {
    // Act + Assert: no worktree recorded
    recordNetLines(m.story(null), m.mergeCommit);
    assert.equal(frontmatter(readFileSync(m.path, "utf8")).net_lines, undefined);

    // Act + Assert: a checkout whose git fails (a bare .git folder is not a repository)
    const broken = join(dirname(m.repo), "broken");
    mkdirSync(join(broken, ".git"), { recursive: true });
    recordNetLines(m.story(broken), m.mergeCommit);
    assert.equal(frontmatter(readFileSync(m.path, "utf8")).net_lines, undefined);
  } finally {
    m.done();
  }
});
