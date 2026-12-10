import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BRIEF_RUN_CAP_MS, activeBriefRuns, briefRuns, changedFiles, worktreeFingerprint } from "./turn-progress";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "turn-progress-"));
  git(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

test("worktreeFingerprint ignores .harness/ edits", () => {
  const dir = repo();
  try {
    const before = worktreeFingerprint(dir);
    assert.ok(before);
    mkdirSync(join(dir, ".harness"));
    writeFileSync(join(dir, ".harness", "state.md"), "x");
    assert.equal(worktreeFingerprint(dir), before);
    writeFileSync(join(dir, ".harness", "state.md"), "xy");
    assert.equal(worktreeFingerprint(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worktreeFingerprint changes on a tracked edit, an untracked file, and a commit", () => {
  const dir = repo();
  try {
    const seen = new Set<string | null>([worktreeFingerprint(dir)]);
    writeFileSync(join(dir, "a.txt"), "two\n");
    seen.add(worktreeFingerprint(dir));
    assert.equal(seen.size, 2);
    writeFileSync(join(dir, "b.txt"), "new");
    seen.add(worktreeFingerprint(dir));
    assert.equal(seen.size, 3);
    writeFileSync(join(dir, "b.txt"), "newer");
    seen.add(worktreeFingerprint(dir));
    assert.equal(seen.size, 4);
    git(dir, "add", "a.txt", "b.txt");
    git(dir, "commit", "-q", "-m", "two");
    seen.add(worktreeFingerprint(dir));
    assert.equal(seen.size, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worktreeFingerprint is null outside a git repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-progress-"));
  try {
    assert.equal(worktreeFingerprint(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("briefRuns lists test-run logs for the step since the window, oldest first", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-progress-"));
  try {
    const logs = join(dir, ".harness", "logs");
    mkdirSync(logs, { recursive: true });
    const put = (name: string, body: string, sec: number) => {
      writeFileSync(join(logs, name), body);
      utimesSync(join(logs, name), sec, sec);
    };
    const fail = "not ok 1 - breaks\n# tests 2\n# fail 1\n";
    put("implement-2026-01-01T00-00-03.log", "# tests 1\n# pass 1\n", 3000);
    put("implement-2026-01-01T00-00-02.log", fail, 2000);
    put("implement-2026-01-01T00-00-01.log", fail, 1000);
    put("implement-2026-01-01T00-00-04.log", "tsc ok\n", 4000);
    put("review-2026-01-01T00-00-06.log", fail, 6000);
    const runs = briefRuns(dir, "implement", 2000 * 1000);
    assert.deepEqual(
      runs.map((r) => [r.name, r.mtimeMs, r.failures]),
      [
        ["implement-2026-01-01T00-00-02.log", 2000 * 1000, ["breaks"]],
        ["implement-2026-01-01T00-00-03.log", 3000 * 1000, []],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("briefRuns is empty when the logs dir is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-progress-"));
  try {
    assert.deepEqual(briefRuns(dir, "implement", 0), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("activeBriefRuns keeps the step's markers with a live pid under the cap, and skips the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-progress-"));
  try {
    const logs = join(dir, ".harness", "logs");
    mkdirSync(logs, { recursive: true });
    const now = Date.parse("2026-01-01T12:00:00.000Z");
    const mark = (name: string, pid: number, ageMs: number) =>
      writeFileSync(join(logs, name), JSON.stringify({ pid, startedAt: new Date(now - ageMs).toISOString() }));
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.equal(BRIEF_RUN_CAP_MS, 60 * 60_000);
    mark(`implement-c1-${process.pid}.running`, process.pid, 5 * 60_000);
    mark(`implement-c1-${dead}.running`, dead, 60_000);
    mark("implement-c1-1.running", process.pid, BRIEF_RUN_CAP_MS);
    mark(`review-${process.pid}.running`, process.pid, 60_000);
    writeFileSync(join(logs, "implement-c1-2.running"), "not json");
    assert.deepEqual(activeBriefRuns(dir, "implement", now), [{ pid: process.pid, startedMs: now - 5 * 60_000 }]);
    assert.deepEqual(activeBriefRuns(join(dir, "missing"), "implement", now), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changedFiles lists changed files outside .harness/ with their mtime", () => {
  // Arrange: a modified tracked file, a nested untracked file, a deleted file, and a .harness/ file
  const dir = repo();
  try {
    writeFileSync(join(dir, "gone.txt"), "x\n");
    git(dir, "add", "gone.txt");
    git(dir, "commit", "-q", "-m", "two");
    writeFileSync(join(dir, "a.txt"), "changed\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "new.ts"), "x");
    rmSync(join(dir, "gone.txt"));
    mkdirSync(join(dir, ".harness"));
    writeFileSync(join(dir, ".harness", "state.md"), "x");
    utimesSync(join(dir, "a.txt"), new Date(5_000_000), new Date(5_000_000));

    // Act
    const files = changedFiles(dir);

    // Assert: relative paths with real mtimes; the deleted and .harness/ files are not listed
    assert.deepEqual(files.map((file) => file.path).sort(), ["a.txt", "src/new.ts"]);
    assert.equal(files.find((file) => file.path === "a.txt")?.mtimeMs, 5_000_000);
    assert.equal(files.find((file) => file.path === "src/new.ts")?.mtimeMs, statSync(join(dir, "src", "new.ts")).mtimeMs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changedFiles is empty for a clean worktree and when git fails", () => {
  const dir = repo();
  try {
    assert.deepEqual(changedFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(changedFiles(join(tmpdir(), "turn-progress-missing-dir")), []);
});
