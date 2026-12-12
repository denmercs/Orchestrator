// Verify against real git and real processes: a temp repo, real ports, and one detached runner started through startVerify.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import { finishVerify, readVerify, realLauncherPorts, realVerifyPorts, snapshotFromJob, startVerify, verifyCommit } from "./verify-run";
import { readCoverageSnapshot } from "./coverage-snapshot";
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
    parallel: 1,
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

// A repo with main, and a branch that edits files; returns what the scope tests need.
function scopeRepo() {
  const f = fixture();
  const commit = (message: string) => {
    // Not `add .`: the fixture leaves an untracked stray.txt that must stay out of the commits
    git(f.repo, "add", "-A", "--", ".", ":!stray.txt");
    git(f.repo, "commit", "-q", "-m", message);
  };
  const write = (file: string, text: string) => {
    mkdirSync(join(f.repo, file, ".."), { recursive: true });
    writeFileSync(join(f.repo, file), text);
  };
  return { ...f, commit, write };
}

test("verifyCommit with real git: a merge commit only reports the branch's own files, not what main added since", async () => {
  const f = scopeRepo();
  try {
    // Arrange: the branch edits a planned and an unplanned file, then merges a later main commit that adds other.ts
    git(f.repo, "checkout", "-q", "-b", "story");
    f.write("planned.ts", "export const a = 1;\n");
    f.write("unplanned.ts", "export const b = 1;\n");
    f.commit("story work");
    git(f.repo, "checkout", "-q", "main");
    f.write("other.ts", "export const c = 1;\n");
    f.commit("main moves on");
    git(f.repo, "checkout", "-q", "story");
    git(f.repo, "merge", "-q", "--no-ff", "-m", "merge main", "main");
    const merge = git(f.repo, "rev-parse", "HEAD");
    // main then moves on again, so a plain diff against main tip would also list later.ts
    git(f.repo, "checkout", "-q", "main");
    f.write("later.ts", "export const d = 1;\n");
    f.commit("main moves on again");
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp });
    // Act
    const result = await verifyCommit({ repo: f.repo, sha: merge, base: "main", config: f.config, storyId: "T3", trigger: "test", jobId: "m-1", home: f.home, tmp: f.tmp, plan: { files: ["planned.ts"], explained: [] } }, ports);
    // Assert: other.ts came from main, so only unplanned.ts is out of scope
    assert.equal(result.ok, false);
    assert.deepEqual(result.scope, { outOfScope: ["unplanned.ts"], explained: [] });
    assert.equal(result.reason, "changed files outside its plan: unplanned.ts");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("verifyCommit with real git: renaming an unplanned file onto a planned path still reports the removed file", async () => {
  const f = scopeRepo();
  try {
    // Arrange: main has shared/stuck.ts; the story moves it to server/x.ts (the plan names server/x.ts)
    f.write("shared/stuck.ts", "export const stuck = 1;\n");
    f.commit("main has stuck");
    git(f.repo, "checkout", "-q", "-b", "story");
    mkdirSync(join(f.repo, "server"), { recursive: true });
    git(f.repo, "mv", "shared/stuck.ts", "server/x.ts");
    f.commit("move it");
    const sha = git(f.repo, "rev-parse", "HEAD");
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp });
    // Act
    const result = await verifyCommit({ repo: f.repo, sha, base: "main", config: f.config, storyId: "T3", trigger: "test", jobId: "r-1", home: f.home, tmp: f.tmp, plan: { files: ["server/x.ts"], explained: [] } }, ports);
    // Assert: the removal is not hidden by rename detection
    assert.equal(result.reason, "changed files outside its plan: shared/stuck.ts");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("verifyCommit with real git: a planned file with a non-ASCII name is in scope", async () => {
  const f = scopeRepo();
  try {
    // Arrange: git quotes such names by default; the plan names docs/café.md
    git(f.repo, "checkout", "-q", "-b", "story");
    f.write("docs/café.md", "hello\n");
    f.commit("add cafe");
    const sha = git(f.repo, "rev-parse", "HEAD");
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp });
    // Act
    const result = await verifyCommit({ repo: f.repo, sha, base: "main", config: f.config, storyId: "T3", trigger: "test", jobId: "u-1", home: f.home, tmp: f.tmp, plan: { files: ["docs/café.md"], explained: [] } }, ports);
    // Assert: nothing is out of scope
    assert.deepEqual(result.scope, { outOfScope: [], explained: [] });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("verifyCommit with real git: an unplanned edit to shared/stuck.ts fails strict before any command runs or checkout is made", async () => {
  const f = scopeRepo();
  try {
    // Arrange: the incident. The plan names server/x.ts; the commit also adds a duplicate function elsewhere.
    git(f.repo, "checkout", "-q", "-b", "story");
    f.write("server/x.ts", "export const x = 1;\n");
    f.write("shared/stuck.ts", "export function stuck() {}\nexport function stuck() {}\n");
    f.commit("x and a duplicate");
    const sha = git(f.repo, "rev-parse", "HEAD");
    const ports = realVerifyPorts({ home: f.home, tmp: f.tmp });
    const config: RepoVerify = { ...f.config, commands: [`node -e "process.exit(0)"`] };
    // Act
    const result = await verifyCommit({ repo: f.repo, sha, base: "main", config, storyId: "T3", trigger: "test", jobId: "i-1", home: f.home, tmp: f.tmp, plan: { files: ["server/x.ts"], explained: [] } }, ports);
    // Assert: named in the reason, and nothing ran or was checked out
    assert.equal(result.ok, false);
    assert.equal(result.reason, "changed files outside its plan: shared/stuck.ts");
    assert.deepEqual(result.commands, []);
    assert.equal(existsSync(join(f.tmp, "ov", "i-1")), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a snapshot written from a verify checkout has headSha equal to the verified sha", async () => {
  const f = fixture();
  try {
    // Arrange: the job's checkout is a worktree at A, while the source repo's HEAD is B
    const checkout = join(f.tmp, "ov", "s-1");
    mkdirSync(join(f.tmp, "ov"), { recursive: true });
    git(f.repo, "worktree", "add", "-q", "--detach", checkout, f.a);
    const jobDir = join(f.home, ".orchestrator", "verify-jobs", "s-1");
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "job.json"), JSON.stringify({ repo: f.repo, sha: f.a, checkout, pid: 0 }));
    const ports = realLauncherPorts({ home: f.home, tmp: f.tmp });
    const initiativeDir = join(f.root, "initiative");
    // Act
    const rel = await snapshotFromJob("s-1", { initiativeDir, storyId: "T4", base: "main" }, ports);
    // Assert: the snapshot is of the verified sha, not the source repo's HEAD
    assert.equal(rel, "coverage/T4.json");
    assert.equal(readCoverageSnapshot(initiativeDir, "T4")?.headSha, f.a);
    assert.notEqual(f.a, f.b);
    assert.equal(await snapshotFromJob("missing", { initiativeDir, storyId: "T4", base: "main" }, ports), null);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
