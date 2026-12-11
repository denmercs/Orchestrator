// Verify against real git and real processes: a temp repo, real ports, and one detached runner started through startVerify.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import { finishVerify, readVerify, realLauncherPorts, realVerifyPorts, startVerify, verifyCommit } from "./verify-run";
import { loadVerifyProgram } from "./verify-program";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const program = loadVerifyProgram(createRequire(join(process.cwd(), "package.json")));
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").split(/\r?\n/).filter((l) => l.startsWith("worktree "));

// Two commits: A's check.js exits 1, B's exits 0. stray.txt is never committed.
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-git-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "check.js"), "process.exit(1);\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "A: failing");
  const a = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "check.js"), "process.exit(0);\n");
  git(repo, "commit", "-q", "-am", "B: passing");
  const b = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "stray.txt"), "not committed\n");
  const config: RepoVerify = {
    commands: ["node check.js", `node -e "process.exit(require('fs').existsSync('stray.txt') ? 1 : 0)"`],
    timeoutMinutes: 2,
    scope: "strict",
    githubStatus: false,
  };
  return { root, repo, a, b, config, home: join(root, "home"), tmp: join(root, "tmp") };
}

test("verifyCommit with real git: A fails, B passes, an untracked file of the source is not in the checkout", async () => {
  const f = fixture();
  try {
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp });
    const base = { repo: f.repo, base: "main", config: f.config, storyId: "T2", trigger: "test", home: f.home, tmp: f.tmp };
    // Act
    const atA = await verifyCommit({ ...base, sha: f.a, jobId: "a-1" }, ports);
    const atB = await verifyCommit({ ...base, sha: f.b, jobId: "b-1" }, ports);
    // Assert: A stops at check.js; B runs both, and the stray-file command passing proves the checkout is clean
    assert.equal(atA.ok, false);
    assert.deepEqual(atA.commands.map((c) => [c.cmd, c.exit]), [["node check.js", 1]]);
    assert.equal(atA.sha, f.a);
    assert.equal(atA.tree, git(f.repo, "rev-parse", `${f.a}^{tree}`));
    assert.equal(atB.ok, true, JSON.stringify(atB));
    assert.deepEqual(atB.commands.map((c) => c.exit), [0, 0]);
    assert.equal(atB.reason, null);
    assert.equal(existsSync(join(f.tmp, "ov", "b-1", "check.js")), true);
    assert.equal(existsSync(join(f.tmp, "ov", "b-1", "stray.txt")), false);
    // Cleanup leaves only the source worktree
    for (const id of ["a-1", "b-1"]) assert.equal(await program.cleanupCheckout(ports, f.repo, join(f.tmp, "ov", id)), true);
    assert.equal(worktrees(f.repo).length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("verifyCommit with real git: a command that outlives its timeout is killed and reported", async () => {
  const f = fixture();
  try {
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp, timer: (ms) => ({ wait: new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 1500))), cancel() {} }) });
    const config: RepoVerify = { ...f.config, commands: [`node -e "setTimeout(() => {}, 600000)"`], timeoutMinutes: 3 };
    const started = Date.now();
    const result = await verifyCommit({ repo: f.repo, sha: f.b, base: "main", config, storyId: "T2", trigger: "test", jobId: "t-1", home: f.home, tmp: f.tmp }, ports);
    assert.equal(result.ok, false);
    assert.equal(result.commands[0].exit, null);
    assert.equal(result.reason, "timed out after 3 min");
    assert.ok(Date.now() - started < 30_000);
    assert.equal(await program.cleanupCheckout(ports, f.repo, join(f.tmp, "ov", "t-1")), true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("startVerify runs the detached node runner for real: read until done, then finish leaves no checkout", async () => {
  const f = fixture();
  try {
    const ports = realLauncherPorts({ home: f.home, tmp: f.tmp });
    const started = await startVerify({ repo: f.repo, sha: f.b, base: "main", config: f.config, storyId: "T2", trigger: "test" }, ports);
    assert.ok("jobId" in started, JSON.stringify(started));
    const { jobId } = started;
    // The runner is detached: poll its result file
    let state = readVerify(jobId, ports);
    const deadline = Date.now() + 60_000;
    while (state.state === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      state = readVerify(jobId, ports);
    }
    assert.equal(state.state, "done", JSON.stringify(state));
    if (state.state !== "done") return;
    assert.equal(state.result.ok, true, JSON.stringify(state.result));
    assert.equal(state.result.sha, f.b);
    await finishVerify(jobId, ports);
    assert.equal(existsSync(join(f.tmp, "ov", jobId)), false);
    assert.deepEqual(readdirSync(join(f.tmp, "ov")), []);
    assert.equal(existsSync(join(f.home, ".orchestrator", "verify-jobs", jobId)), false);
    assert.equal(worktrees(f.repo).length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
