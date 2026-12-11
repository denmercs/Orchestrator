import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readHead } from "./head";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("readHead: a repo gives the commit and tree git reports", async () => {
  // Arrange: a repo with one commit
  const dir = mkdtempSync(join(tmpdir(), "head-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "t");
    writeFileSync(join(dir, "a.txt"), "a");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "one");
    // Act + Assert: both ids equal what git rev-parse says
    assert.deepEqual(await readHead(dir), { sha: git(dir, "rev-parse", "HEAD"), tree: git(dir, "rev-parse", "HEAD^{tree}") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readHead: a folder that is not a repo gives null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "head-none-"));
  try {
    assert.equal(await readHead(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
