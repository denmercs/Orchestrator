import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { gitPort } from "./git.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "git-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

function repo(): string {
  git(tmp, "init", "-b", "main");
  writeFileSync(join(tmp, "a.txt"), "one\n");
  git(tmp, "add", ".");
  git(tmp, "commit", "-m", "init");
  return git(tmp, "rev-parse", "HEAD");
}

test("a clean tree has a code hash equal to the commit", () => {
  // Arrange: a committed repo with no changes.
  const head = repo();
  const port = gitPort(tmp);

  // Act + Assert: a clean tree is identified by its commit alone.
  assert.equal(port.commit(), head);
  assert.equal(port.codeHash(), head);
});

test("an edit to a tracked file makes the code hash commit plus 8 hex", () => {
  // Arrange: a committed repo.
  const head = repo();

  // Act: edit a tracked file.
  writeFileSync(join(tmp, "a.txt"), "two\n");

  // Assert: the hash is the commit plus a digest of the edit.
  assert.match(gitPort(tmp).codeHash() ?? "", new RegExp(`^${head}[+][0-9a-f]{8}$`));
});

test("mergeBase returns the fork commit for a branch with an extra commit", () => {
  // Arrange: a feature branch one commit past main.
  const fork = repo();
  git(tmp, "checkout", "-b", "feature");
  writeFileSync(join(tmp, "b.txt"), "b\n");
  git(tmp, "add", ".");
  git(tmp, "commit", "-m", "extra");

  // Act + Assert: the merge base is where the branch left main.
  assert.equal(gitPort(tmp).mergeBase("main"), fork);
});

test("outside a git repo everything is null and nothing throws", () => {
  // Arrange: a folder that is not a repo.
  const port = gitPort(tmp);

  // Act + Assert: no commit, hash or merge base, and no throw.
  assert.equal(port.commit(), null);
  assert.equal(port.codeHash(), null);
  assert.equal(port.mergeBase("main"), null);
});

test("a new untracked file changes the code hash, and editing it changes the hash again", () => {
  // Arrange: a clean repo, then a file git does not track yet.
  const head = repo();
  const port = gitPort(tmp);
  writeFileSync(join(tmp, "new.txt"), "first\n");

  // Act
  const first = port.codeHash();
  writeFileSync(join(tmp, "new.txt"), "second\n");
  const second = port.codeHash();

  // Assert: not the clean commit, and the edit is seen.
  assert.match(first ?? "", new RegExp(`^${head}[+][0-9a-f]{8}$`));
  assert.match(second ?? "", new RegExp(`^${head}[+][0-9a-f]{8}$`));
  assert.notEqual(first, second);
});

test("a git-ignored file does not change the code hash", () => {
  // Arrange: an ignored file in an otherwise clean repo.
  writeFileSync(join(tmp, ".gitignore"), "ignored.txt\n");
  const head = repo();

  // Act
  writeFileSync(join(tmp, "ignored.txt"), "x\n");

  // Assert
  assert.equal(gitPort(tmp).codeHash(), head);
});
