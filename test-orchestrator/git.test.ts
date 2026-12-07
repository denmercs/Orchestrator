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
  const head = repo();
  const port = gitPort(tmp);
  assert.equal(port.commit(), head);
  assert.equal(port.codeHash(), head);
});

test("an edit to a tracked file makes the code hash commit plus 8 hex", () => {
  const head = repo();
  writeFileSync(join(tmp, "a.txt"), "two\n");
  assert.match(gitPort(tmp).codeHash() ?? "", new RegExp(`^${head}[+][0-9a-f]{8}$`));
});

test("mergeBase returns the fork commit for a branch with an extra commit", () => {
  const fork = repo();
  git(tmp, "checkout", "-b", "feature");
  writeFileSync(join(tmp, "b.txt"), "b\n");
  git(tmp, "add", ".");
  git(tmp, "commit", "-m", "extra");
  assert.equal(gitPort(tmp).mergeBase("main"), fork);
});

test("outside a git repo everything is null and nothing throws", () => {
  const port = gitPort(tmp);
  assert.equal(port.commit(), null);
  assert.equal(port.codeHash(), null);
  assert.equal(port.mergeBase("main"), null);
});
