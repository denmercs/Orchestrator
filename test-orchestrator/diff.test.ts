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

test("a pure rename, with no content change and so no +++ line, reports the old path as removed", () => {
  const diff = ["diff --git a/old.js b/new.js", "similarity index 100%", "rename from old.js", "rename to new.js"].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "old.js", lines: [], removed: true }]);
});

test("a removed line that looks like a header does not start a new file", () => {
  // "-- gone" removed is printed "--- gone"; "++ add" added is printed "+++ add".
  const diff = ["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -3 +3 @@", "--- gone", "+++ add", edit].join("\n");

  assert.deepEqual(parseDiff(diff), [{ file: "q.sql", lines: [3] }, { file: "src/cart.js", lines: [12, 13, 32] }]);
});

test("a rename with an edit reports the new path, and the old path as removed", () => {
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

  assert.deepEqual(parseDiff(diff), [{ file: "old.js", lines: [], removed: true }, { file: "moved/new.js", lines: [2] }]);
});

test("a deleted file is reported as removed under its old path, binary files are skipped, and the files around them still parse", () => {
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

  assert.deepEqual(parseDiff(diff), [{ file: "gone.js", lines: [], removed: true }, { file: "src/cart.js", lines: [12, 13, 32] }]);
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

test("gitDiff from a subfolder of the repo reports paths relative to that folder, tracked and untracked alike", async () => {
  // Arrange: the app lives in app/, as the fixture app does; one tracked file edited, one new file added.
  const { dir, git } = tempRepo();
  try {
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "cart.js"), "one\ntwo\n");
    git("add", "."); git("commit", "-q", "-m", "app");
    writeFileSync(join(dir, "app", "cart.js"), "one\nTWO\n");
    writeFileSync(join(dir, "app", "new.js"), "x\n");
    writeFileSync(join(dir, "a.js"), "one\nTWO\nthree\n"); // outside the app: not a change to it

    // Act
    const changed = parseDiff(await gitDiff(join(dir, "app")));

    // Assert: paths are app-relative, so they match the test map's keys.
    assert.deepEqual(changed, [{ file: "cart.js", lines: [2] }, { file: "new.js", lines: [1] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitDiff ignores the user's diff prefix and quoting config", async () => {
  // Arrange: a user who diffs without prefixes, and an edited non-ASCII file name.
  const { dir, git } = tempRepo();
  try {
    git("config", "diff.noprefix", "true");
    writeFileSync(join(dir, "café.js"), "one\ntwo\n");
    git("add", "."); git("commit", "-q", "-m", "cafe");
    writeFileSync(join(dir, "café.js"), "one\nTWO\n");

    // Act
    const changed = parseDiff(await gitDiff(dir));

    // Assert
    assert.deepEqual(changed, [{ file: "café.js", lines: [2] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gitDiff reports a deleted file and a renamed file under their old paths", async () => {
  // Arrange: delete one tracked file and rename another without editing it.
  const { dir, git } = tempRepo();
  try {
    writeFileSync(join(dir, "b.js"), "keep\nme\n");
    git("add", "."); git("commit", "-q", "-m", "b");
    rmSync(join(dir, "a.js"));
    git("mv", "b.js", "c.js");

    // Act
    const changed = parseDiff(await gitDiff(dir));

    // Assert
    assert.deepEqual(changed.filter((c) => c.removed).map((c) => c.file).sort(), ["a.js", "b.js"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
