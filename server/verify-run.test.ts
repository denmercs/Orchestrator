import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as realFs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { RepoVerify } from "../shared/repo-pipeline";
import type { VerifyJob, VerifyResult, VerifyRunJob } from "../shared/verify";
import { finishVerify, readVerify, realLauncherPorts, realVerifyPorts, startVerify, verifyCommit, type VerifyLauncherPorts } from "./verify-run";
import { loadVerifyProgram, type VerifyProgramPorts } from "./verify-program";

const program = loadVerifyProgram(createRequire(join(process.cwd(), "package.json")));

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO = join(tmpdir(), "some-repo");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Spec = { code?: number; output?: string; ms?: number; never?: boolean; onRun?: (cwd: string) => void };

// Fake ports over a real temp home and tmp: git and the commands are scripted, the filesystem is real.
function harness(options: { platform?: string; git?: (args: string[]) => string | undefined; specs?: Record<string, Spec>; timesOut?: boolean; fs?: Partial<typeof realFs>; onWorktree?: (checkout: string) => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), "verify-run-"));
  roots.push(root);
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const calls = { git: [] as { args: string[]; cwd: string }[], runs: [] as { cmd: string; cwd: string; env: Record<string, string | undefined>; detached: boolean }[], sleeps: [] as number[], exec: [] as [string, string[]][], kills: [] as [number, string][] };
  let clock = 1_000_000;
  const ports: VerifyProgramPorts = {
    platform: options.platform ?? "linux",
    arch: "x64",
    nodeVersion: "v22.0.0",
    pid: 4242,
    env: { PATH: "/bin", HOME: "/h", PASEO_AGENT_ID: "a1", PASEO_SOCKET: "s", NODE_TEST_CONTEXT: "child-v8", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--import /loader.mjs", ORCHESTRATOR_HOME: "/o" },
    home,
    tmp,
    fs: { ...realFs, ...options.fs } as typeof realFs,
    now: () => clock,
    sleep: async (ms) => void calls.sleeps.push(ms),
    timer: () => ({ wait: options.timesOut ? Promise.resolve() : new Promise<void>(() => {}), cancel() {} }),
    git: async (args, cwd) => {
      calls.git.push({ args, cwd });
      const answer = options.git?.(args);
      if (answer === "throw") throw new Error(`git ${args.join(" ")} failed`);
      if (args[0] === "-c" && args.includes("add")) {
        const checkout = args[args.length - 2];
        mkdirSync(checkout, { recursive: true });
        options.onWorktree?.(checkout);
      }
      if (answer !== undefined) return answer;
      return args[0] === "rev-parse" ? `tree-of-${args[1]}` : "";
    },
    run: (cmd, runOptions) => {
      calls.runs.push({ cmd, cwd: runOptions.cwd, env: runOptions.env, detached: runOptions.detached });
      const spec = options.specs?.[cmd] ?? {};
      spec.onRun?.(runOptions.cwd);
      clock += spec.ms ?? 10;
      return { pid: 555, output: () => spec.output ?? "", done: spec.never ? new Promise<number>(() => {}) : Promise.resolve(spec.code ?? 0) };
    },
    execFile: (file, args) => void calls.exec.push([file, args]),
    kill: (pid, signal) => void calls.kills.push([pid, signal]),
  };
  return { root, home, tmp, ports, calls };
}

const config = (over: Partial<RepoVerify> = {}): RepoVerify => ({ commands: ["npm test"], timeoutMinutes: 5, scope: "strict", githubStatus: false, parallel: 1, ...over });
const jobOf = (h: { home: string; tmp: string }, over: Partial<VerifyRunJob> = {}): VerifyRunJob => ({
  repo: REPO, sha: SHA, base: "origin/main", config: config(), storyId: "T2", trigger: "pr", jobId: `${SHA.slice(0, 12)}-1`, home: h.home, tmp: h.tmp, ...over,
});
const resultFile = (h: { home: string }, jobId = `${SHA.slice(0, 12)}-1`) => join(h.home, ".orchestrator", "verify-jobs", jobId, "result.json");

test("verifyCommit: a commit the repo does not have is a failed run with that reason, and no checkout is made", async () => {
  // Arrange: cat-file says the commit is missing
  const h = harness({ git: (args) => (args[0] === "cat-file" ? "throw" : undefined) });
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: a result, a reason naming the commit, no worktree, no command run
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", new RegExp(SHA));
  assert.equal(result.scope, "not run");
  assert.equal(h.calls.git.some((c) => c.args.includes("worktree")), false);
  assert.deepEqual(h.calls.runs, []);
  assert.deepEqual(JSON.parse(readFileSync(resultFile(h), "utf8")), result);
});

test("verifyCommit: origin is fetched for the branch only when a branch is given, before the commit check", async () => {
  const withBranch = harness();
  await verifyCommit(jobOf(withBranch, { branch: "feat/x" }), withBranch.ports);
  const argsOf = (h: ReturnType<typeof harness>) => h.calls.git.map((c) => c.args.slice(0, 2).join(" "));
  assert.deepEqual(argsOf(withBranch).slice(0, 2), ["fetch origin", "cat-file -e"]);
  assert.deepEqual(withBranch.calls.git[0].args, ["fetch", "origin", "feat/x"]);
  const without = harness();
  await verifyCommit(jobOf(without), without.ports);
  assert.equal(argsOf(without).some((a) => a.startsWith("fetch")), false);
});

test("verifyCommit: the checkout is a detached worktree of the sha under <tmp>/ov/<jobId>, made from the repo root", async () => {
  const h = harness();
  await verifyCommit(jobOf(h), h.ports);
  const add = h.calls.git.find((c) => c.args.includes("worktree"));
  assert.deepEqual(add?.args, ["-c", "core.longpaths=true", "worktree", "add", "--detach", join(h.tmp, "ov", `${SHA.slice(0, 12)}-1`), SHA]);
  assert.equal(add?.cwd, REPO);
});

test("verifyCommit: commands run in order in the checkout and the run stops at the first failure", async () => {
  // Arrange: the second of three commands fails
  const h = harness({ specs: { "npm run lint": { code: 3, output: "lint broke" }, "npm run build": { code: 0 } } });
  const job = jobOf(h, { config: config({ commands: ["npm test", "npm run lint", "npm run build"] }) });
  // Act
  const result = await verifyCommit(job, h.ports);
  // Assert: build never ran; the rows, the reason and the cwd say what happened
  const checkout = join(h.tmp, "ov", job.jobId);
  assert.deepEqual(h.calls.runs.map((r) => [r.cmd, r.cwd]), [["npm test", checkout], ["npm run lint", checkout]]);
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.exit]), [["npm test", 0], ["npm run lint", 3]]);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /npm run lint/);
  assert.match(result.reason ?? "", /3/);
});

const PROOF = { cmd: "node bin/cli.mjs --help", expect: "Usage: cli" };

test("proof: a proof that exits 0 and prints the Expect text is a kind proof row after the commands, and the run passes", async () => {
  // Arrange: the proof's full output has the Expect text on its first line, far above the 40-line tail
  const output = ["Usage: cli", ...Array.from({ length: 60 }, (_, i) => `noise ${i}`)].join("\n");
  const h = harness({ specs: { [PROOF.cmd]: { output } } });
  // Act
  const result = await verifyCommit(jobOf(h, { proof: PROOF }), h.ports);
  // Assert: the proof ran last, in the checkout, and is marked as the proof
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.kind]), [["npm test", undefined], [PROOF.cmd, "proof"]]);
  assert.equal(h.calls.runs[1].cwd, join(h.tmp, "ov", `${SHA.slice(0, 12)}-1`));
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
});

test("proof: a non-zero exit fails the run, even when the output has the Expect text", async () => {
  // Arrange
  const h = harness({ specs: { [PROOF.cmd]: { code: 2, output: "Usage: cli" } } });
  // Act
  const result = await verifyCommit(jobOf(h, { proof: PROOF }), h.ports);
  // Assert
  assert.equal(result.commands[1].kind, "proof");
  assert.equal(result.commands[1].exit, 2);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /proof/);
});

test("proof: output without the Expect text fails the run and the reason names the missing text", async () => {
  // Arrange: exit 0 but something else printed
  const h = harness({ specs: { [PROOF.cmd]: { output: "something else" } } });
  // Act
  const result = await verifyCommit(jobOf(h, { proof: PROOF }), h.ports);
  // Assert
  assert.equal(result.commands[1].exit, 0);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /Usage: cli/);
});

test("proof: a missing proof (null) is a failing proof row saying there is no ## Proof in the plan, and nothing is run for it", async () => {
  // Arrange
  const h = harness();
  // Act
  const result = await verifyCommit(jobOf(h, { proof: null }), h.ports);
  // Assert: only the real command ran; the proof row is synthetic
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  const row = result.commands[1];
  assert.equal(row.kind, "proof");
  assert.notEqual(row.exit, 0);
  assert.match(row.tail, /no ## Proof in the plan/);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /no ## Proof in the plan/);
});

test("proof: an exempt story gets no proof row and passes on its commands alone", async () => {
  // Arrange
  const h = harness();
  // Act
  const result = await verifyCommit(jobOf(h, { proof: "exempt" }), h.ports);
  // Assert
  assert.deepEqual(result.commands.map((c) => c.cmd), ["npm test"]);
  assert.equal(result.ok, true);
});

test("proof: a failed command skips the proof, so neither a row nor a run is made for it", async () => {
  // Arrange: the test command fails
  const h = harness({ specs: { "npm test": { code: 1 } } });
  // Act
  const result = await verifyCommit(jobOf(h, { proof: PROOF }), h.ports);
  // Assert
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.deepEqual(result.commands.map((c) => c.kind), [undefined]);
  assert.equal(result.ok, false);
});

test("verifyCommit: result.json holds sha, tree, ok, rows with timing and a 40-line tail of non-empty lines", async () => {
  // Arrange: 60 numbered lines with blank lines between
  const output = Array.from({ length: 60 }, (_, i) => `line ${i + 1}\n`).join("\n");
  const h = harness({ specs: { "npm test": { output, ms: 250 } } });
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: the file is the returned result, and the tail is lines 21..60
  const written = JSON.parse(readFileSync(resultFile(h), "utf8")) as VerifyResult;
  assert.deepEqual(written, result);
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.sha, SHA);
  assert.equal(result.tree, `tree-of-${SHA}^{tree}`);
  const lines = result.commands[0].tail.split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines[0], "line 21");
  assert.equal(lines[39], "line 60");
  assert.equal(result.commands[0].ms, 250);
  assert.equal(readdirSync(join(h.home, ".orchestrator", "verify-jobs", jobOf(h).jobId)).some((f) => f.endsWith(".tmp")), false);
});

test("verifyCommit: a command that never exits is killed with its whole tree on linux (process group)", async () => {
  // Arrange: the fake clock fires the timeout at once
  const h = harness({ timesOut: true, specs: { "npm test": { never: true, output: "still going" } } });
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: group kill, spawned detached, exit null, the reason names the limit
  assert.deepEqual(h.calls.kills, [[-555, "SIGKILL"]]);
  assert.equal(h.calls.runs[0].detached, true);
  assert.deepEqual(h.calls.exec, []);
  assert.equal(result.commands[0].exit, null);
  assert.equal(result.commands[0].tail, "still going");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timed out after 5 min");
});

test("verifyCommit: on win32 a timeout runs taskkill /T /F on the pid, and the command is not detached", async () => {
  const h = harness({ platform: "win32", timesOut: true, specs: { "npm test": { never: true } } });
  await verifyCommit(jobOf(h), h.ports);
  assert.deepEqual(h.calls.exec, [["taskkill", ["/PID", "555", "/T", "/F"]]]);
  assert.deepEqual(h.calls.kills, []);
  assert.equal(h.calls.runs[0].detached, false);
});

test("verifyCommit: the command env is CI=1 and ORCHESTRATOR_VERIFY=1 with the agent host's variables removed", async () => {
  const h = harness();
  await verifyCommit(jobOf(h), h.ports);
  const env = h.calls.runs[0].env;
  assert.equal(env.CI, "1");
  assert.equal(env.ORCHESTRATOR_VERIFY, "1");
  assert.equal(env.PATH, "/bin");
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith("PASEO_") || k === "NODE_TEST_CONTEXT" || k === "ELECTRON_RUN_AS_NODE" || k === "NODE_OPTIONS" || k === "ORCHESTRATOR_HOME"), []);
});

// Scope: the story's changed files against its plan, checked before any checkout is made.
function scopeGit(changed: string[]) {
  return (args: string[]) => (args[0] === "merge-base" ? "mb123" : args.includes("diff") ? changed.join("\n") : undefined);
}
const gitNames = (h: ReturnType<typeof harness>) => h.calls.git.map((c) => (c.args[0] === "-c" ? c.args.filter((a) => a !== "-c" && !a.includes("=")).slice(0, 2).join(" ") : c.args[0]));
const plan = (files: string[] | null) => ({ files, explained: [] });

test("scope: strict fails a story that changed files outside its plan, before any checkout or command", async () => {
  // Arrange: the plan names server/x.ts; the story changed a and b
  const h = harness({ git: scopeGit(["a", "b"]) });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]) }), h.ports);
  // Assert: the reason lists them, nothing was checked out or run, and the diff was asked from the merge base
  assert.equal(result.ok, false);
  assert.equal(result.reason, "changed files outside its plan: a, b");
  assert.deepEqual(result.scope, { outOfScope: ["a", "b"], explained: [] });
  assert.deepEqual(h.calls.runs, []);
  assert.equal(h.calls.git.some((c) => c.args.includes("worktree")), false);
  assert.deepEqual(h.calls.git.find((c) => c.args[0] === "merge-base")?.args, ["merge-base", "origin/main", SHA]);
  assert.deepEqual(h.calls.git.find((c) => c.args.includes("diff"))?.args, ["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", "mb123", SHA]);
});

test("scope: a path whose Scope changes note could not be read gets its own reason but stays out of scope", async () => {
  // Arrange: a.ts is simply unplanned; c.ts has a note that did not parse
  const h = harness({ git: scopeGit(["a.ts", "c.ts"]) });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: { files: ["server/x.ts"], explained: [], unreadable: ["c.ts"] } }), h.ports);
  // Assert: the reason separates the two, and both still count as a scope failure
  assert.equal(result.ok, false);
  assert.equal(result.reason, "changed files outside its plan: a.ts; a note for c.ts under Scope changes couldn't be read");
  assert.deepEqual(result.scope, { outOfScope: ["a.ts", "c.ts"], explained: [], unreadable: ["c.ts"] });
});

test("scope: only an unreadable note on the changed path gives just the could-not-be-read reason", async () => {
  const h = harness({ git: scopeGit(["c.ts"]) });
  const result = await verifyCommit(jobOf(h, { plan: { files: ["server/x.ts"], explained: [], unreadable: ["c.ts"] } }), h.ports);
  assert.equal(result.reason, "a note for c.ts under Scope changes couldn't be read");
  assert.deepEqual(result.scope, { outOfScope: ["c.ts"], explained: [], unreadable: ["c.ts"] });
});

test("scope: a change inside the plan passes and records a clean scope", async () => {
  // Arrange: the story changed only the planned file
  const h = harness({ git: scopeGit(["server/x.ts"]) });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]) }), h.ports);
  // Assert: it ran and nothing is out of scope
  assert.equal(result.ok, true);
  assert.deepEqual(result.scope, { outOfScope: [], explained: [] });
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
});

test("scope: warn runs the commands and records what was outside the plan", async () => {
  // Arrange: a and b are outside the plan, scope is warn
  const h = harness({ git: scopeGit(["a", "b"]) });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]), config: config({ scope: "warn" }) }), h.ports);
  // Assert: the run passes and still records the list
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.deepEqual(result.scope, { outOfScope: ["a", "b"], explained: [] });
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
});

test("scope: off makes no merge-base or diff call, records off and runs the commands", async () => {
  // Arrange: scope is off
  const h = harness({ git: scopeGit(["a"]) });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]), config: config({ scope: "off" }) }), h.ports);
  // Assert: no git call about the diff, the commands ran
  assert.equal(result.scope, "off");
  assert.equal(result.ok, true);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.equal(gitNames(h).includes("diff"), false);
  assert.equal(gitNames(h).includes("merge-base"), false);
  assert.equal(gitNames(h).includes("worktree add"), true);
});

test("scope: no plan, or a plan with no files, records no plan files and runs the commands", async () => {
  // Arrange: no plan, a plan without files, and an empty list
  for (const job of [undefined, plan(null), plan([])]) {
    const h = harness({ git: scopeGit(["a"]) });
    // Act
    const result = await verifyCommit(jobOf(h, { plan: job }), h.ports);
    // Assert: the check is skipped, not failed
    assert.equal(result.scope, "no plan files");
    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
    assert.equal(gitNames(h).includes("diff"), false);
  }
});

// Refactor checks: the job's named checks run over the story's diff, before any checkout is made.
test("checks: a refactor whose diff grows net source lines fails with the growth reason, before any checkout or command", async () => {
  // Arrange: the diff adds 5 source lines and removes 1
  const h = harness({ git: (args) => (args[0] === "merge-base" ? "mb123" : args.includes("--numstat") ? "5\t1\tserver/a.ts" : undefined) });
  // Act
  const result = await verifyCommit(jobOf(h, { checks: ["tests-pinned", "no-growth"] }), h.ports);
  // Assert: the reason names the growth, nothing was checked out or run, and the numstat was asked from the merge base
  assert.equal(result.ok, false);
  assert.equal(result.reason, "refactor grew net source lines by 4");
  assert.deepEqual(h.calls.runs, []);
  assert.equal(h.calls.git.some((c) => c.args.includes("worktree")), false);
  assert.deepEqual(h.calls.git.find((c) => c.args.includes("--numstat"))?.args, ["-c", "core.quotepath=off", "diff", "--numstat", "--no-renames", "mb123", SHA]);
});

test("checks: a job without checks makes no numstat or diff call", async () => {
  // Arrange: a feature story, no checks
  const h = harness();
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: it ran its commands and git never diffed
  assert.equal(result.ok, true);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.equal(h.calls.git.some((c) => c.args.includes("diff") || c.args.includes("--numstat") || c.args.includes("-U0")), false);
});

const failingMergeBase = (args: string[]) => (args[0] === "merge-base" ? "throw" : undefined);

test("scope: when git cannot list the changes, strict fails with that reason and runs nothing", async () => {
  // Arrange: merge-base throws
  const h = harness({ git: failingMergeBase });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]) }), h.ports);
  // Assert: a failed run naming the cause, no command ran
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /^could not list the story's changes: .*merge-base/);
  assert.deepEqual(h.calls.runs, []);
});

test("scope: when git cannot list the changes, warn goes on and records an empty check", async () => {
  // Arrange: merge-base throws, scope is warn
  const h = harness({ git: failingMergeBase });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]), config: config({ scope: "warn" }) }), h.ports);
  // Assert: the commands ran and nothing is recorded as out of scope
  assert.equal(result.ok, true);
  assert.deepEqual(result.scope, { outOfScope: [], explained: [] });
});

// Dependencies: a lockfile in the checkout, installs done by a fake `npm ci` that leaves a node_modules folder.
function lockedHarness(over: Parameters<typeof harness>[0] = {}) {
  const links: [string, string, string | undefined][] = [];
  const h = harness({
    ...over,
    fs: { symlinkSync: ((target: string, path: string, type?: string) => void links.push([target, path, type])) as typeof realFs.symlinkSync, ...over.fs },
    onWorktree: (checkout) => {
      writeFileSync(join(checkout, "package.json"), "{}");
      writeFileSync(join(checkout, "package-lock.json"), '{"lock":1}');
    },
    specs: { "npm ci": { onRun: (cwd) => mkdirSync(join(cwd, "node_modules", "dep"), { recursive: true }) }, ...over.specs },
  });
  return { ...h, links };
}
const cacheDirs = (h: { home: string }) => readdirSync(join(h.home, ".orchestrator", "verify-deps"));

test("dependencies: a cache miss installs once in a temp folder, renames it to the hash and links node_modules in", async () => {
  const h = lockedHarness();
  const job = jobOf(h);
  const result = await verifyCommit(job, h.ports);
  // Assert: install ran in <hash>.tmp-<pid>, which is now <hash>/ with its marker; the link points into it (dir symlink on linux)
  const installs = h.calls.runs.filter((r) => r.cmd === "npm ci");
  assert.equal(installs.length, 1);
  const [hash] = cacheDirs(h);
  assert.match(hash, /^[0-9a-f]{32}$/);
  assert.equal(installs[0].cwd, join(h.home, ".orchestrator", "verify-deps", `${hash}.tmp-4242`));
  assert.equal(existsSync(join(h.home, ".orchestrator", "verify-deps", hash, ".ok")), true);
  assert.equal(existsSync(join(h.home, ".orchestrator", "verify-deps", hash, "node_modules", "dep")), true);
  assert.deepEqual(h.links, [[join(h.home, ".orchestrator", "verify-deps", hash, "node_modules"), join(h.tmp, "ov", job.jobId, "node_modules"), "dir"]]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.commands.map((c) => c.cmd), ["npm ci", "npm test"]);
});

test("dependencies: a second run with the same lockfile installs nothing and links the cached folder (a junction on win32)", async () => {
  const h = lockedHarness({ platform: "win32" });
  await verifyCommit(jobOf(h), h.ports);
  h.calls.runs.length = 0;
  h.links.length = 0;
  const second = jobOf(h, { jobId: `${SHA.slice(0, 12)}-2` });
  const result = await verifyCommit(second, h.ports);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.equal(h.links.length, 1);
  assert.equal(h.links[0][2], "junction");
  assert.equal(result.ok, true);
  assert.deepEqual(cacheDirs(h).length, 1);
});

test("dependencies: another install command is another cache entry", async () => {
  const h = lockedHarness({ specs: { "pnpm i": {} } });
  await verifyCommit(jobOf(h), h.ports);
  await verifyCommit(jobOf(h, { jobId: `${SHA.slice(0, 12)}-2`, config: config({ install: "pnpm i" }) }), h.ports);
  assert.equal(cacheDirs(h).length, 2);
});

test("dependencies: another node version is another cache entry (native modules are built per ABI)", async () => {
  const h = lockedHarness();
  await verifyCommit(jobOf(h), h.ports);
  await verifyCommit(jobOf(h, { jobId: `${SHA.slice(0, 12)}-2` }), { ...h.ports, nodeVersion: "v24.1.0" });
  assert.equal(cacheDirs(h).length, 2);
});

test("dependencies: a cache another run completed while ours installed is kept, not deleted, and linked", async () => {
  // Arrange: while our install runs, a second run finishes the same entry (marker and a file it is using)
  const verifyDeps = (h: { home: string }) => join(h.home, ".orchestrator", "verify-deps");
  const h = lockedHarness({
    specs: {
      "npm ci": {
        onRun: (cwd) => {
          mkdirSync(join(cwd, "node_modules", "ours"), { recursive: true });
          const dest = cwd.replace(/\.tmp-4242$/, "");
          mkdirSync(join(dest, "node_modules", "theirs"), { recursive: true });
          writeFileSync(join(dest, ".ok"), "ok\n");
        },
      },
    },
  });
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: their folder survives intact, our temp folder is gone, and the checkout links to the cache
  const [hash] = readdirSync(verifyDeps(h));
  assert.equal(readdirSync(verifyDeps(h)).length, 1);
  assert.equal(existsSync(join(verifyDeps(h), hash, "node_modules", "theirs")), true);
  assert.equal(h.links.length, 1);
  assert.equal(h.links[0][0], join(verifyDeps(h), hash, "node_modules"));
  assert.equal(result.ok, true);
});

test("dependencies: a failed install is a failed run with its row, no cache entry and no commands run", async () => {
  const h = lockedHarness({ specs: { "npm ci": { code: 1, output: "ERESOLVE" } } });
  const result = await verifyCommit(jobOf(h), h.ports);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "install failed");
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.exit, c.tail]), [["npm ci", 1, "ERESOLVE"]]);
  assert.deepEqual(cacheDirs(h), []);
  assert.deepEqual(h.links, []);
});

test("dependencies: no lockfile and no install command means no install; an explicit install runs in the checkout", async () => {
  const none = harness();
  await verifyCommit(jobOf(none), none.ports);
  assert.deepEqual(none.calls.runs.map((r) => r.cmd), ["npm test"]);
  const explicit = harness({ specs: { "make deps": {} } });
  const job = jobOf(explicit, { config: config({ install: "make deps" }) });
  await verifyCommit(job, explicit.ports);
  assert.deepEqual(explicit.calls.runs.map((r) => [r.cmd, r.cwd]), [["make deps", join(explicit.tmp, "ov", job.jobId)], ["npm test", join(explicit.tmp, "ov", job.jobId)]]);
});

// Cleanup and sweep, through the launcher's own entry points.
function launcher(h: { home: string; tmp: string }, over: Partial<VerifyLauncherPorts> = {}) {
  const spawned: { job: VerifyRunJob; log: string }[] = [];
  const alive = new Set<number>();
  const ports: VerifyLauncherPorts = { home: h.home, tmp: h.tmp, now: () => Date.now(), spawn: (job, log) => {
    spawned.push({ job, log });
    return 700 + spawned.length;
  }, alive: (pid) => alive.has(pid), ...over };
  return { ports, spawned, alive };
}
const startJob = (over: Partial<VerifyJob> = {}): VerifyJob => ({ repo: REPO, sha: SHA, base: "origin/main", config: config(), storyId: "T2", trigger: "pr", ...over });
const age = (path: string, ms: number) => utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms));
const DAY = 24 * 60 * 60 * 1000;

test("cleanup: a checkout held by EBUSY twice is removed after two 500 ms waits, with the worktree removed and pruned", async () => {
  // Arrange: a launcher whose program ports have an rm that fails twice
  const h = harness();
  const checkout = join(h.tmp, "ov", "job-1");
  mkdirSync(join(checkout, "src"), { recursive: true });
  let failures = 2;
  const ports = realVerifyPorts({
    home: h.home,
    tmp: h.tmp,
    git: h.ports.git,
    sleep: h.ports.sleep,
    fs: { ...realFs, rmSync: ((path: string, opts?: realFs.RmOptions) => {
      if (failures-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      realFs.rmSync(path, opts);
    }) as typeof realFs.rmSync },
  });
  // Act: through the program, the way finishVerify calls it
  const gone = await program.cleanupCheckout(ports, REPO, checkout);
  // Assert
  assert.equal(gone, true);
  assert.equal(existsSync(checkout), false);
  assert.deepEqual(h.calls.sleeps, [500, 500]);
  assert.deepEqual(h.calls.git.map((c) => c.args.join(" ")), [`worktree remove --force ${checkout}`, "worktree prune"]);
});

test("cleanup: five EBUSY failures give up without throwing and say the folder is still there", async () => {
  const h = harness();
  const checkout = join(h.tmp, "ov", "job-2");
  mkdirSync(checkout, { recursive: true });
  const ports = realVerifyPorts({ home: h.home, tmp: h.tmp, git: h.ports.git, sleep: h.ports.sleep, fs: { ...realFs, rmSync: (() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); }) as typeof realFs.rmSync } });
  const gone = await program.cleanupCheckout(ports, REPO, checkout);
  assert.equal(gone, false);
  assert.deepEqual(h.calls.sleeps, [500, 500, 500, 500]);
});

test("startVerify: it writes job.json, starts the runner for the job and returns the job id", async () => {
  const h = harness();
  const l = launcher(h);
  const started = await startVerify(startJob({ branch: "feat/x" }), l.ports);
  assert.deepEqual(started, { jobId: `${SHA.slice(0, 12)}-1` });
  assert.equal(l.spawned.length, 1);
  const dir = join(h.home, ".orchestrator", "verify-jobs", `${SHA.slice(0, 12)}-1`);
  assert.equal(l.spawned[0].log, join(dir, "runner.log"));
  assert.equal(l.spawned[0].job.jobId, `${SHA.slice(0, 12)}-1`);
  const stored = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
  assert.equal(stored.pid, 701);
  assert.equal(stored.repo, REPO);
  assert.equal(stored.sha, SHA);
  assert.equal(stored.branch, "feat/x");
  assert.equal(stored.checkout, join(h.tmp, "ov", `${SHA.slice(0, 12)}-1`));
});

test("startVerify: a second start for the same repo while the first runner lives is queued; another repo, or a dead runner, starts", async () => {
  const h = harness();
  const l = launcher(h);
  await startVerify(startJob(), l.ports);
  l.alive.add(701);
  // Same repo, runner alive: queued, nothing spawned
  assert.deepEqual(await startVerify(startJob({ sha: "f".repeat(40) }), l.ports), { queued: true });
  assert.equal(l.spawned.length, 1);
  // Another repo: its own runner
  assert.deepEqual(await startVerify(startJob({ repo: join(tmpdir(), "other-repo") }), l.ports), { jobId: `${SHA.slice(0, 12)}-2` });
  // Runner for the first repo is gone: it starts again
  l.alive.clear();
  assert.deepEqual(await startVerify(startJob({ sha: "f".repeat(40) }), l.ports), { jobId: `${"f".repeat(12)}-1` });
  assert.equal(l.spawned.length, 3);
});

test("startVerify: the lock is on the repo key: two checkouts with one key queue, different keys both start, a written result frees the key", async () => {
  const h = harness();
  const l = launcher(h);
  const key = "github.com/acme/app";
  const first = (await startVerify(startJob({ repoKey: key }), l.ports)) as { jobId: string };
  l.alive.add(701);
  // Same key from another checkout path, runner alive and no result: queued, nothing spawned
  const other = join(tmpdir(), "other-checkout");
  assert.deepEqual(await startVerify(startJob({ repo: other, repoKey: key, sha: "f".repeat(40) }), l.ports), { queued: true });
  assert.equal(l.spawned.length, 1);
  // A different key starts even though the first runner lives
  assert.equal("jobId" in (await startVerify(startJob({ repo: join(tmpdir(), "third"), repoKey: "github.com/acme/other" }), l.ports)), true);
  assert.equal(l.spawned.length, 2);
  // The first runner writes its result: the key is free again
  writeFileSync(resultFile(h, first.jobId), JSON.stringify({ sha: SHA, tree: "t", ok: true, commands: [], reason: null }));
  assert.equal("jobId" in (await startVerify(startJob({ repo: other, repoKey: key, sha: "f".repeat(40) }), l.ports)), true);
});

test("startVerify: a same-key runner that died with no result does not hold the key", async () => {
  const h = harness();
  const l = launcher(h);
  const key = "github.com/acme/app";
  // Arrange: a live runner holds the key, so a second start is queued
  await startVerify(startJob({ repoKey: key }), l.ports);
  l.alive.add(701);
  const next = startJob({ repo: join(tmpdir(), "fourth"), repoKey: key, sha: "e".repeat(40) });
  assert.deepEqual(await startVerify(next, l.ports), { queued: true });
  // Act: the runner dies without writing a result
  l.alive.delete(701);
  // Assert: the next start gets a job id
  assert.equal("jobId" in (await startVerify(next, l.ports)), true);
});

test("startVerify: with config.parallel 2 two runs of one key start and the third is queued", async () => {
  const h = harness();
  const l = launcher(h);
  const key = "github.com/acme/app";
  const job = (n: number) => startJob({ repo: join(tmpdir(), `wt-${n}`), repoKey: key, sha: String(n).repeat(40), config: config({ parallel: 2 }) });
  // Act: two live runners hold the key
  assert.equal("jobId" in (await startVerify(job(1), l.ports)), true);
  l.alive.add(701);
  assert.equal("jobId" in (await startVerify(job(2), l.ports)), true);
  l.alive.add(702);
  // Assert: the third waits, and nothing was spawned for it
  assert.deepEqual(await startVerify(job(3), l.ports), { queued: true });
  assert.equal(l.spawned.length, 2);
});

test("startVerify: a repo whose runner already wrote its result is not busy even while the process lingers", async () => {
  const h = harness();
  const l = launcher(h);
  const { jobId } = (await startVerify(startJob(), l.ports)) as { jobId: string };
  l.alive.add(701);
  writeFileSync(resultFile(h, jobId), JSON.stringify({ sha: SHA, tree: "t", ok: true, commands: [], reason: null }));
  assert.equal("jobId" in (await startVerify(startJob({ sha: "e".repeat(40) }), l.ports)), true);
});

test("readVerify: running while the runner lives, done with the result, lost when it died with none", async () => {
  const h = harness();
  const l = launcher(h);
  const { jobId } = (await startVerify(startJob(), l.ports)) as { jobId: string };
  l.alive.add(701);
  assert.deepEqual(readVerify(jobId, l.ports), { state: "running" });
  l.alive.clear();
  assert.deepEqual(readVerify(jobId, l.ports), { state: "lost" });
  const result: VerifyResult = { sha: SHA, tree: "t", ok: true, commands: [], reason: null, scope: "off" };
  writeFileSync(resultFile(h, jobId), JSON.stringify(result));
  assert.deepEqual(readVerify(jobId, l.ports), { state: "done", result });
  assert.deepEqual(readVerify("nope-1", l.ports), { state: "lost" });
  assert.deepEqual(readVerify("../escape", l.ports), { state: "lost" });
});

test("readVerify: a runner that writes its result and exits between the two reads is done, not lost", async () => {
  const h = harness();
  const l = launcher(h);
  const { jobId } = (await startVerify(startJob(), l.ports)) as { jobId: string };
  const result: VerifyResult = { sha: SHA, tree: "t", ok: true, commands: [], reason: null, scope: "off" };
  // The pid check is where the runner finishes: the result appears just as it reports the process gone
  const racing: VerifyLauncherPorts = { ...l.ports, alive: () => {
    writeFileSync(resultFile(h, jobId), JSON.stringify(result));
    return false;
  } };
  assert.deepEqual(readVerify(jobId, racing), { state: "done", result });
});

test("finishVerify: the checkout and the job folder are removed; an unknown job is a no-op", async () => {
  const h = harness();
  const l = launcher(h);
  const { jobId } = (await startVerify(startJob(), l.ports)) as { jobId: string };
  mkdirSync(join(h.tmp, "ov", jobId, "src"), { recursive: true });
  await finishVerify(jobId, l.ports);
  assert.equal(existsSync(join(h.tmp, "ov", jobId)), false);
  assert.equal(existsSync(join(h.home, ".orchestrator", "verify-jobs", jobId)), false);
  await finishVerify("never-1", l.ports);
  await finishVerify("../escape", l.ports);
});

test("startVerify: the sweep removes ov and job folders older than a day and nothing else", async () => {
  // Arrange: an old and a fresh folder in each place, plus an old folder that is not ours
  const h = harness();
  const jobs = join(h.home, ".orchestrator", "verify-jobs");
  const folders = [join(h.tmp, "ov", "old"), join(h.tmp, "ov", "fresh"), join(jobs, "old"), join(jobs, "fresh"), join(h.tmp, "other-old")];
  for (const f of folders) mkdirSync(f, { recursive: true });
  for (const f of [folders[0], folders[2], folders[4]]) age(f, 2 * DAY);
  // Act
  await startVerify(startJob(), launcher(h).ports);
  // Assert
  assert.deepEqual(folders.map((f) => existsSync(f)), [false, true, false, true, true]);
});

test("realLauncherPorts: alive is false for pid 0 and for a pid that is gone, true for this process", async () => {
  const ports = realLauncherPorts();
  assert.equal(ports.alive(0), false);
  assert.equal(ports.alive(process.pid), true);
  // A child that has exited: its pid is gone
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(ports.alive(child.pid ?? 0), false);
});

const TESTORCH_CMD = "npm run testorch -- test";
const summaryAt = (cwd: string) => {
  mkdirSync(join(cwd, ".test-orchestrator"), { recursive: true });
  return join(cwd, ".test-orchestrator", "last-summary.json");
};
const failure = (id: string, name: string) => ({ id, file: `${id}.test.ts`, name });
const writeSummary = (cwd: string, summary: object) => writeFileSync(summaryAt(cwd), JSON.stringify(summary));

test("verifyCommit: a testorch run that exits 0 with only flaky tests passes, lists them, and the next command still runs", async () => {
  // Arrange: testorch exits 0 on a flaky-only run and writes its summary
  const h = harness({ specs: { [TESTORCH_CMD]: { code: 0, onRun: (cwd) => writeSummary(cwd, { failed: 0, failures: [], rootCauses: [], flaky: [{ testId: "c.test.ts > wobbles" }] }) } } });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ commands: [TESTORCH_CMD, "npm run build"] }) }), h.ports);
  // Assert: passed, both commands ran, the flaky test is reported
  assert.equal(result.ok, true);
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.exit]), [[TESTORCH_CMD, 0], ["npm run build", 0]]);
  assert.deepEqual(result.testorch, { flaky: ["c.test.ts > wobbles"], groups: [], failed: 0 });
});

test("verifyCommit: a non-zero exit with a 'failed: 0' summary still fails on the exit code", async () => {
  // Arrange: something other than testorch's tests broke (a chained command, a crash after the summary)
  const h = harness({ specs: { [TESTORCH_CMD]: { code: 1, onRun: (cwd) => writeSummary(cwd, { failed: 0, failures: [], rootCauses: [], flaky: [{ testId: "c.test.ts > wobbles" }] }) } } });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ commands: [TESTORCH_CMD, "npm run build"] }) }), h.ports);
  // Assert
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /exited with 1/);
  assert.deepEqual(result.commands.map((c) => c.cmd), [TESTORCH_CMD]);
});

test("verifyCommit: a testorch run with two root causes fails with the count in the reason, and counts one as '1 root cause'", async () => {
  // Arrange: two unlinked failures give two groups
  const two = harness({ specs: { [TESTORCH_CMD]: { code: 1, onRun: (cwd) => writeSummary(cwd, { failed: 2, failures: [failure("f1", "one"), failure("f2", "two")], rootCauses: [], flaky: [] }) } } });
  const one = harness({ specs: { [TESTORCH_CMD]: { code: 1, onRun: (cwd) => writeSummary(cwd, { failed: 1, failures: [failure("f1", "one")], rootCauses: [], flaky: [] }) } } });
  // Act
  const resultTwo = await verifyCommit(jobOf(two, { config: config({ commands: [TESTORCH_CMD] }) }), two.ports);
  const resultOne = await verifyCommit(jobOf(one, { config: config({ commands: [TESTORCH_CMD] }) }), one.ports);
  // Assert
  assert.equal(resultTwo.ok, false);
  assert.equal(resultTwo.reason, "`npm run testorch -- test` failed: 2 root causes");
  assert.equal(resultTwo.testorch?.groups.length, 2);
  assert.equal(resultOne.reason, "`npm run testorch -- test` failed: 1 root cause");
});

test("verifyCommit: with no readable testorch result (missing, malformed or stale) the exit code decides and testorch is null; a non-testorch command gives null too", async () => {
  const fail = (extra: object) => ({ [TESTORCH_CMD]: { code: 1, ...extra } });
  const run = async (specs: Record<string, Spec>, cmd = TESTORCH_CMD) => {
    const h = harness({ specs });
    return verifyCommit(jobOf(h, { config: config({ commands: [cmd] }) }), h.ports);
  };
  // Act
  const missing = await run(fail({}));
  const malformed = await run(fail({ onRun: (cwd: string) => writeFileSync(summaryAt(cwd), "{not json") }));
  const stale = await run(fail({ onRun: (cwd: string) => { writeSummary(cwd, { failed: 0, failures: [], rootCauses: [], flaky: [{ testId: "x" }] }); utimesSync(summaryAt(cwd), 1, 1); } }));
  const plain = await run({ "npm test": { code: 0, onRun: (cwd) => writeSummary(cwd, { failed: 1, failures: [failure("f1", "one")], rootCauses: [], flaky: [] }) } }, "npm test");
  // Assert: the failing ones fail on the exit code, with no testorch; the plain command passes and its file is never read
  for (const result of [missing, malformed, stale]) {
    assert.equal(result.ok, false);
    assert.equal(result.reason, `${TESTORCH_CMD} exited with 1`);
    assert.equal(result.testorch, null);
  }
  assert.equal(plain.ok, true);
  assert.equal(plain.testorch, null);
});

test("verifyCommit: a test that failed in an earlier Verify of the same repo and passes in this one is listed as flaky, because testorch's history is carried across checkouts", async () => {
  // Arrange: a fake testorch that appends a history line, then applies testorch's rule (passed and failed at one code hash => flaky)
  // to whatever history it finds in its own checkout
  const key = "github.com/acme/wobbly";
  const testId = "t.test.ts > wobbles";
  let passes = false;
  const specs: Record<string, Spec> = {
    [TESTORCH_CMD]: {
      code: 1,
      onRun: (cwd: string) => {
        specs[TESTORCH_CMD].code = passes ? 0 : 1;
        const histFile = join(cwd, ".test-orchestrator", "history.jsonl");
        const before = existsSync(histFile) ? readFileSync(histFile, "utf8") : "";
        writeFileSync(histFile, `${before}${JSON.stringify({ codeHash: "h1", outcomes: { [testId]: passes } })}\n`);
        const runs = readFileSync(histFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { codeHash: string; outcomes: Record<string, boolean> });
        const seen = new Set(runs.filter((r) => r.codeHash === "h1").map((r) => r.outcomes[testId]));
        writeSummary(cwd, { failed: passes ? 0 : 1, failures: passes ? [] : [failure("f1", "wobbles")], rootCauses: [], flaky: seen.size === 2 ? [{ testId }] : [] });
      },
    },
  };
  const h = harness({ specs });
  const job = (n: number) => jobOf(h, { repoKey: key, jobId: `${SHA.slice(0, 12)}-${n}`, config: config({ commands: [TESTORCH_CMD] }) });
  // Act: run 1 fails the test (its checkout is gone afterwards), run 2 is a fresh checkout where it passes
  const first = await verifyCommit(job(1), h.ports);
  rmSync(join(h.tmp, "ov"), { recursive: true, force: true });
  passes = true;
  const second = await verifyCommit(job(2), h.ports);
  // Assert: run 1 has no history to compare with; run 2 sees run 1's line and reports the test as flaky
  assert.equal(first.ok, false);
  assert.deepEqual(first.testorch?.flaky, []);
  assert.equal(second.ok, true);
  assert.deepEqual(second.testorch?.flaky, [testId]);
});

test("verifyCommit: a command that does not run testorch leaves no history cache or data folder behind", async () => {
  // Arrange: the default config runs only `npm test`
  const h = harness();
  // Act
  const result = await verifyCommit(jobOf(h, { repoKey: "github.com/acme/plain" }), h.ports);
  // Assert: the run happened, and still no history cache or data folder was made
  assert.equal(result.ok, true);
  assert.deepEqual(result.commands.map((c) => c.cmd), ["npm test"]);
  assert.equal(existsSync(join(h.home, ".orchestrator", "verify-testorch")), false);
  assert.equal(existsSync(join(h.tmp, "ov", `${SHA.slice(0, 12)}-1`, ".test-orchestrator")), false);
});

test("verifyCommit: a testorch run that times out still saves the history line it wrote", async () => {
  // Arrange: the fake testorch appends a history line, then never exits; the fake clock fires the timeout at once
  const line = JSON.stringify({ codeHash: "h1", outcomes: { "t.test.ts > hangs": false } });
  const h = harness({
    timesOut: true,
    specs: { [TESTORCH_CMD]: { never: true, onRun: (cwd: string) => writeFileSync(join(cwd, ".test-orchestrator", "history.jsonl"), `${line}\n`) } },
  });
  // Act
  const result = await verifyCommit(jobOf(h, { repoKey: "github.com/acme/hangs", config: config({ commands: [TESTORCH_CMD] }) }), h.ports);
  // Assert: it timed out, and the cache holds the line
  assert.equal(result.reason, "timed out after 5 min");
  const folders = readdirSync(join(h.home, ".orchestrator", "verify-testorch"));
  assert.equal(folders.length, 1);
  assert.equal(readFileSync(join(h.home, ".orchestrator", "verify-testorch", folders[0], "history.jsonl"), "utf8"), `${line}\n`);
});

const LINT = "npx biome check --error-on-warnings";
const lintGit = (files: string) => (args: string[]) => (args.includes("--diff-filter=d") ? files : args[0] === "merge-base" ? "base123" : undefined);

test("lint: with config.lint the changed files are listed from the merge-base (deletions dropped) and linted in the checkout before the commands", async () => {
  // Arrange: two changed files; every command passes
  const h = harness({ git: lintGit("a.ts\nsrc/b c.ts\n") });
  const job = jobOf(h, { config: config({ lint: LINT }) });
  // Act
  const result = await verifyCommit(job, h.ports);
  // Assert: the diff names the merge-base and sha, the quoted files follow the lint command, and its row is first and counts the files
  const diff = h.calls.git.find((c) => c.args.includes("--diff-filter=d"));
  assert.deepEqual(diff?.args, ["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", "--diff-filter=d", "base123", SHA]);
  assert.equal(h.calls.git.some((c) => c.args[0] === "merge-base" && c.args[1] === "origin/main" && c.args[2] === SHA), true);
  const checkout = join(h.tmp, "ov", job.jobId);
  assert.deepEqual(h.calls.runs.map((r) => [r.cmd, r.cwd]), [[`${LINT} 'a.ts' 'src/b c.ts'`, checkout], ["npm test", checkout]]);
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.exit, c.kind, c.lintFiles]), [[LINT, 0, "lint", 2], ["npm test", 0, undefined, undefined]]);
  assert.equal(result.ok, true);
});

test("lint: a failing lint fails the run with its reason, and the commands still run", async () => {
  // Arrange: lint exits 1
  const h = harness({ git: lintGit("a.ts"), specs: { [`${LINT} 'a.ts'`]: { code: 1, output: "a.ts:1 error" } } });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ lint: LINT }) }), h.ports);
  // Assert
  assert.equal(result.ok, false);
  assert.equal(result.reason, `${LINT} exited with 1`);
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.exit, c.kind]), [[LINT, 1, "lint"], ["npm test", 0, undefined]]);
  assert.equal(result.commands[0].tail, "a.ts:1 error");
});

test("lint: lint and a failing command both leave their rows", async () => {
  // Arrange: lint and the test command both fail
  const h = harness({ git: lintGit("a.ts"), specs: { [`${LINT} 'a.ts'`]: { code: 1 }, "npm test": { code: 2 } } });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ lint: LINT }) }), h.ports);
  // Assert: both rows are there and the run failed
  assert.equal(result.ok, false);
  assert.deepEqual(result.commands.map((c) => c.exit), [1, 2]);
});

test("lint: no changed files means no lint row and no lint run", async () => {
  // Arrange: the diff is empty
  const h = harness({ git: lintGit("") });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ lint: LINT }) }), h.ports);
  // Assert: the diff was asked, and only the command ran
  assert.equal(h.calls.git.some((c) => c.args.includes("--diff-filter=d")), true);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.deepEqual(result.commands.map((c) => c.cmd), ["npm test"]);
  assert.equal(result.ok, true);
});

test("lint: a lint run that times out fails the run with the timeout reason and the commands do not run", async () => {
  // Arrange: lint never exits and the fake clock fires the timeout at once
  const h = harness({ timesOut: true, git: lintGit("a.ts"), specs: { [`${LINT} 'a.ts'`]: { never: true } } });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ lint: LINT }) }), h.ports);
  // Assert: the lint row is there, the reason names the timeout, and npm test never started
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timed out after 5 min");
  assert.deepEqual(result.commands.map((c) => c.kind), ["lint"]);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), [`${LINT} 'a.ts'`]);
});

test("lint: git failing to list the changes fails the run with a named reason, even with scope off", async () => {
  // Arrange: scope off so only lint asks git for the changes, and the merge-base call throws
  const h = harness({ git: (args) => (args[0] === "merge-base" ? "throw" : undefined) });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ scope: "off", lint: LINT }) }), h.ports);
  // Assert: a named reason rather than "verify could not run", and no command ran
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /^could not list the story's changes for lint: .*merge-base/);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), []);
});

test("lint: a repo with no lint makes no extra git call and no lint row", async () => {
  // Arrange: no lint configured
  const h = harness();
  // Act
  const result = await verifyCommit(jobOf(h), h.ports);
  // Assert: git never asked for a merge-base or diff, and the row is untagged
  assert.equal(h.calls.git.some((c) => c.args[0] === "merge-base" || c.args.includes("diff")), false);
  assert.deepEqual(result.commands.map((c) => c.kind), [undefined]);
});

test("lint: a repo with no lint and scope off makes no diff or merge-base call and leaves no lint row", async () => {
  // Arrange: scope off and no lint, so nothing should ask git about the changes; a lint-less run must look as before
  const h = harness({ git: lintGit("a.ts") });
  // Act
  const result = await verifyCommit(jobOf(h, { plan: plan(["server/x.ts"]), config: config({ scope: "off" }) }), h.ports);
  // Assert: only the command ran, its row is untagged, and git was never asked for a diff or merge-base
  assert.equal(result.ok, true);
  assert.deepEqual(h.calls.runs.map((r) => r.cmd), ["npm test"]);
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.kind, c.lintFiles]), [["npm test", undefined, undefined]]);
  assert.equal(gitNames(h).some((n) => n === "merge-base" || n.includes("diff")), false);
});

test("lint: with scope off the lint step still lists changed files and runs", async () => {
  // Arrange: scope off but lint set; lint's file listing does not depend on the scope check
  const h = harness({ git: lintGit("a.ts") });
  // Act
  const result = await verifyCommit(jobOf(h, { config: config({ scope: "off", lint: LINT }) }), h.ports);
  // Assert: the lint row comes first, then the command
  assert.deepEqual(result.commands.map((c) => [c.cmd, c.kind]), [[LINT, "lint"], ["npm test", undefined]]);
});
