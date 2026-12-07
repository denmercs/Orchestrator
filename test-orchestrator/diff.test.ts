import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitDiff, parseDiff } from "./diff.ts";

const edit = [
  "diff --git a/src/cart.js b/src/cart.js",
  "index 111..222 100644",
  "--- a/src/cart.js",
  "+++ b/src/cart.js",
  "@@ -12 +12,2 @@ export function applyDiscount(total) {",
  "-  return total * 0.9;",
  "+  const off = total * 0.1;",
  "+  return total - off;",
  "@@ -30,0 +32 @@",
  "+// added",
].join("\n");

test("an edit gives the new-side lines it changed, one entry per hunk merged under the file", () => {
  assert.deepEqual(parseDiff(edit), [{ file: "src/cart.js", lines: [12, 13, 32] }]);
});

test("a pure deletion counts the line where it happened on the new side, so the enclosing function is changed", () => {
  // Arrange: two lines removed after new-side line 4; nothing is added.
  const diff = ["diff --git a/a.js b/a.js", "--- a/a.js", "+++ b/a.js", "@@ -5,2 +4,0 @@ function f() {", "-x", "-y"].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "a.js", lines: [5] }]);
});

test("a new file lists every added line", () => {
  const diff = [
    "diff --git a/new.js b/new.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.js",
    "@@ -0,0 +1,3 @@",
    "+a",
    "+b",
    "+c",
  ].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "new.js", lines: [1, 2, 3] }]);
});

test("a rename with an edit reports the new path", () => {
  const diff = [
    "diff --git a/old.js b/moved/new.js",
    "similarity index 80%",
    "rename from old.js",
    "rename to moved/new.js",
    "--- a/old.js",
    "+++ b/moved/new.js",
    "@@ -2 +2 @@",
    "-a",
    "+b",
  ].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "moved/new.js", lines: [2] }]);
});

test("deleted files and binary files are skipped, and the files around them still parse", () => {
  const diff = [
    "diff --git a/gone.js b/gone.js",
    "deleted file mode 100644",
    "--- a/gone.js",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-a",
    "-b",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
    edit,
  ].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "src/cart.js", lines: [12, 13, 32] }]);
});

test("an empty diff has no changes", () => {
  assert.deepEqual(parseDiff(""), []);
});

// A real repo: a.js committed on main with three lines.
function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "testorch-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.js"), "one\ntwo\nthree\n");
  git("add", "."); git("commit", "-q", "-m", "base");
  return { dir, git };
}

test("gitDiff with no base reports tracked edits against HEAD and untracked files as all-added", async () => {
  // Arrange: line 2 edited in a tracked file, and a new untracked two-line file.
  const { dir } = tempRepo();
  try {
    writeFileSync(join(dir, "a.js"), "one\nTWO\nthree\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "new.js"), "x\ny\n");

    // Act
    const changed = parseDiff(await gitDiff(dir));

    // Assert
    assert.deepEqual(changed, [{ file: "a.js", lines: [2] }, { file: "src/new.js", lines: [1, 2] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitDiff with a base diffs the working tree against the merge base, ignoring the base branch's own commits", async () => {
  // Arrange: main moves on (changes line 1) after the feature branch forks; the feature edits line 3.
  const { dir, git } = tempRepo();
  try {
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.js"), "one\ntwo\nTHREE\n");
    git("commit", "-qam", "feature edit");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "a.js"), "ONE\ntwo\nthree\n");
    git("commit", "-qam", "main moves on");
    git("checkout", "-q", "feature");

    // Act
    const changed = parseDiff(await gitDiff(dir, "main"));

    // Assert: only the feature's line, not main's line 1.
    assert.deepEqual(changed, [{ file: "a.js", lines: [3] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
