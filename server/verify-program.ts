import { SCOPE_PROGRAM } from "./verify-scope";
import { REFACTOR_PROGRAM } from "./verify-refactor";
import { HISTORY_PROGRAM } from "./verify-history";
import { TESTORCH_PROGRAM } from "./verify-testorch";

// The Verify runner, as a small Node program kept as source text (the shape of server/pack-guard-program.ts) because the plugin
// ships as one CJS bundle: there is no script file to point a detached process at, so `startVerify` runs `node -e <program>`.
//
// The program is plain CommonJS. It takes every side effect through a `ports` object (git, run, timer, sleep, fs, env, platform,
// home, tmp), so tests run the same code with fakes and the detached runner runs it with `realPorts()`.
//
// One job proves one commit in a clean checkout, in order:
//   1. fetch origin <branch> when given, then check the commit exists (a missing commit is a failed run);
//      When the job names `checks` (a refactor story), its diff from the merge base is checked first, also before the checkout:
//      net source growth and changed existing test assertions fail the run; a job without checks makes no git call for this;
//   2. `git worktree add --detach <tmp>/ov/<jobId> <sha>`;
//   3. dependencies: one install per lockfile hash in <home>/.orchestrator/verify-deps/<hash>/, linked in as node_modules;
//   4. when the repo sets `lint`: the story's changed files (merge-base of the base and the sha, deletions dropped) are linted in
//      the checkout, one row tagged kind "lint"; no changed files means no row. A failed lint fails the run but the commands still run;
//   5. each command, stopping at the first failure, with a scrubbed env and a timeout that kills the whole process tree. When a
//      command runs testorch, its history.jsonl is seeded from <home>/.orchestrator/verify-testorch/<repo hash>/ before the
//      commands and the new lines are saved back after them (pass, fail or timeout), so testorch can see flaky tests across runs;
//   5b. when the job has a proof: it runs after the commands pass, one row tagged kind "proof"; it passes on exit 0 and the Expect
//      text anywhere in its output (a null proof is a failing row, "exempt" or none adds no row);
//   6. <home>/.orchestrator/verify-jobs/<jobId>/result.json, written atomically:
//        { sha, tree, ok, commands: [{ cmd, exit, ms, tail, kind?, lintFiles? }], reason, scope }
// The checkout is left for the caller; `cleanupCheckout` removes it (`finishVerify`), and `sweep` removes what a dead runner left.
//
// No backticks or dollar-brace in the source below: it sits inside a template literal.

export const VERIFY_PROGRAM = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");

${SCOPE_PROGRAM}
${REFACTOR_PROGRAM}
${TESTORCH_PROGRAM}
${HISTORY_PROGRAM}
const TAIL_LINES = 40;
const OUTPUT_CAP = 512 * 1024;
const RM_TRIES = 5;
const RM_WAIT_MS = 500;
const SWEEP_AGE_MS = 24 * 60 * 60 * 1000;

const tail = (text) => String(text || "").split(/\r?\n/).filter((line) => line.trim()).slice(-TAIL_LINES).join("\n");
const errorText = (error) => String((error && error.message) || error);
const shellQuote = (text) => "'" + String(text).replace(/'/g, "'\\''") + "'";
const jobsDir = (ports) => path.join(ports.home, ".orchestrator", "verify-jobs");

// The real side effects. Overrides replace any of them (home and tmp are how tests and the launcher choose the folders).
function realPorts(overrides) {
  const ports = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    pid: process.pid,
    env: process.env,
    home: os.homedir(),
    tmp: os.tmpdir(),
    fs,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // A timeout that can be cancelled, so a finished command leaves no timer behind.
    timer: (ms) => {
      let handle;
      const wait = new Promise((resolve) => { handle = setTimeout(resolve, ms); });
      return { wait, cancel: () => clearTimeout(handle) };
    },
    git: (args, cwd) =>
      new Promise((resolve, reject) => {
        cp.execFile("git", args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 }, (error, stdout, stderr) => {
          if (error) reject(new Error(String(stderr || error.message).trim()));
          else resolve(String(stdout).trim());
        });
      }),
    // One shell command: { pid, output(), done: Promise<exit code> }. Detached off Windows so the whole group can be killed.
    run: (command, options) => {
      const child = cp.spawn(command, { cwd: options.cwd, env: options.env, shell: true, windowsHide: true, detached: options.detached, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const add = (chunk) => {
        output += chunk;
        if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP);
      };
      child.stdout.on("data", add);
      child.stderr.on("data", add);
      const done = new Promise((resolve) => {
        child.on("error", (error) => { add(errorText(error)); resolve(1); });
        child.on("close", (code) => resolve(code === null ? 1 : code));
      });
      return { pid: child.pid, output: () => output, done };
    },
    execFile: (file, args) => { cp.execFileSync(file, args, { windowsHide: true, stdio: "ignore" }); },
    kill: (pid, signal) => process.kill(pid, signal),
  };
  return Object.assign(ports, overrides || {});
}

// The command's environment: the caller's, without the agent host's and the test runner's variables.
function scrubEnv(env) {
  const out = {};
  for (const key of Object.keys(env || {})) {
    if (/^(PASEO|ORCHESTRATOR)_/i.test(key) || key === "NODE_TEST_CONTEXT" || key === "ELECTRON_RUN_AS_NODE" || key === "NODE_OPTIONS") continue;
    out[key] = env[key];
  }
  out.CI = "1";
  out.ORCHESTRATOR_VERIFY = "1";
  return out;
}

function killTree(ports, pid) {
  try {
    if (ports.platform === "win32") ports.execFile("taskkill", ["/PID", String(pid), "/T", "/F"]);
    else ports.kill(-pid, "SIGKILL");
  } catch (error) {
    try { if (ports.platform !== "win32") ports.kill(pid, "SIGKILL"); } catch (again) {}
  }
}

// Runs one command. A timeout kills the tree and gives exit null.
async function runCommand(ports, cmd, cwd, timeoutMs) {
  const started = ports.now();
  const child = ports.run(cmd, { cwd, env: scrubEnv(ports.env), detached: ports.platform !== "win32" });
  const timer = ports.timer(timeoutMs);
  let outcome;
  try {
    outcome = await Promise.race([child.done.then((code) => ({ code })), timer.wait.then(() => ({ timedOut: true }))]);
  } finally {
    timer.cancel();
  }
  if (outcome.timedOut) killTree(ports, child.pid);
  const row = { cmd, exit: outcome.timedOut ? null : outcome.code, ms: ports.now() - started, tail: tail(child.output()) };
  return { row, timedOut: Boolean(outcome.timedOut), output: String(child.output() || "") };
}

function writeResult(ports, jobId, result) {
  const dir = path.join(jobsDir(ports), jobId);
  const file = path.join(dir, "result.json");
  ports.fs.mkdirSync(dir, { recursive: true });
  const tmpFile = file + "." + ports.pid + ".tmp";
  ports.fs.writeFileSync(tmpFile, JSON.stringify(result, null, 2) + "\n", "utf8");
  ports.fs.renameSync(tmpFile, file);
}

// node_modules is a link into the shared cache: drop the link itself before anything deletes the folder around it.
function dropLink(ports, checkout) {
  const link = path.join(checkout, "node_modules");
  try {
    if (!ports.fs.lstatSync(link).isSymbolicLink()) return;
    try { ports.fs.unlinkSync(link); } catch (error) { ports.fs.rmdirSync(link); }
  } catch (error) {}
}

// Dependencies. Returns null, or { reason } for a failed install. Rows go into commands.
async function installDeps(ports, job, checkout, commands, timeoutMs) {
  const lock = path.join(checkout, "package-lock.json");
  const install = job.config.install;
  if (!ports.fs.existsSync(lock)) {
    if (!install) return null;
    const ran = await runCommand(ports, install, checkout, timeoutMs);
    commands.push(ran.row);
    return ran.row.exit === 0 ? null : { reason: ran.timedOut ? "timed out after " + job.config.timeoutMinutes + " min" : "install failed" };
  }
  const command = install || "npm ci";
  const hash = crypto.createHash("sha256").update(ports.fs.readFileSync(lock)).update("\0" + command + "\0" + ports.nodeVersion + "\0" + ports.platform + "\0" + ports.arch).digest("hex").slice(0, 32);
  const cache = path.join(ports.home, ".orchestrator", "verify-deps");
  const dest = path.join(cache, hash);
  if (!ports.fs.existsSync(path.join(dest, ".ok"))) {
    const work = dest + ".tmp-" + ports.pid;
    ports.fs.rmSync(work, { recursive: true, force: true });
    ports.fs.mkdirSync(work, { recursive: true });
    ports.fs.copyFileSync(lock, path.join(work, "package-lock.json"));
    ports.fs.copyFileSync(path.join(checkout, "package.json"), path.join(work, "package.json"));
    const ran = await runCommand(ports, command, work, timeoutMs);
    commands.push(ran.row);
    if (ran.row.exit !== 0) {
      try { ports.fs.rmSync(work, { recursive: true, force: true }); } catch (error) {}
      return { reason: ran.timedOut ? "timed out after " + job.config.timeoutMinutes + " min" : "install failed" };
    }
    ports.fs.writeFileSync(path.join(work, ".ok"), "ok\n", "utf8");
    if (ports.fs.existsSync(path.join(dest, ".ok"))) {
      // Another run finished the same install while ours ran, and may already be using it: keep theirs, never delete it.
      ports.fs.rmSync(work, { recursive: true, force: true });
    } else {
      ports.fs.rmSync(dest, { recursive: true, force: true });
      try {
        ports.fs.renameSync(work, dest);
      } catch (error) {
        // Lost the race in the gap above: use theirs.
        ports.fs.rmSync(work, { recursive: true, force: true });
        if (!ports.fs.existsSync(path.join(dest, ".ok"))) throw error;
      }
    }
  }
  ports.fs.symlinkSync(path.join(dest, "node_modules"), path.join(checkout, "node_modules"), ports.platform === "win32" ? "junction" : "dir");
  return null;
}

// Proves job.sha. Never throws: every failure is a result.
async function verifyCommit(job, ports) {
  const checkout = path.join(ports.tmp, "ov", job.jobId);
  const timeoutMs = job.config.timeoutMinutes * 60 * 1000;
  const commands = [];
  let tree = "";
  // Recorded on every result. Stays "not run" for a run that failed before the scope step; the step sets it.
  let scope = "not run";
  // The last testorch result read after a testorch command; null when none was readable.
  let testorch = null;
  // Set once testorch history was seeded: the cache folder and how many lines the checkout started with.
  let history = null;
  const finish = (ok, reason) => {
    if (history) saveHistory(ports, history.dir, checkout, history.seeded);
    const result = { sha: job.sha, tree, ok, commands, reason, scope, testorch };
    writeResult(ports, job.jobId, result);
    return result;
  };
  try {
    if (job.branch) {
      try { await ports.git(["fetch", "origin", job.branch], job.repo); } catch (error) {}
    }
    try {
      await ports.git(["cat-file", "-e", job.sha + "^{commit}"], job.repo);
    } catch (error) {
      return finish(false, "commit " + job.sha + " is not in the repo");
    }
    tree = await ports.git(["rev-parse", job.sha + "^{tree}"], job.repo);
    const mode = job.config.scope || "strict";
    const plan = job.plan;
    if (mode === "off") {
      scope = "off";
    } else if (!plan || !plan.files || plan.files.length === 0) {
      scope = "no plan files";
    } else {
      let changed = null;
      try {
        const base = await ports.git(["merge-base", job.base, job.sha], job.repo);
        const names = await ports.git(["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", base, job.sha], job.repo);
        changed = names.split(/\r?\n/).filter((line) => line.trim());
      } catch (error) {
        if (mode === "strict") return finish(false, "could not list the story's changes: " + errorText(error));
        scope = { outOfScope: [], explained: [] };
      }
      if (changed) {
        scope = scopeCheck({ changed, planned: plan.files, explained: plan.explained || [] });
        if (mode === "strict" && scope.outOfScope.length > 0) {
          const unreadable = plan.unreadable || [];
          const unplanned = scope.outOfScope.filter((p) => unreadable.indexOf(p) < 0);
          const unread = scope.outOfScope.filter((p) => unreadable.indexOf(p) >= 0);
          if (unread.length > 0) scope.unreadable = unread;
          const parts = [];
          if (unplanned.length > 0) parts.push("changed files outside its plan: " + unplanned.join(", "));
          unread.forEach((p) => parts.push("a note for " + p + " under Scope changes couldn't be read"));
          return finish(false, parts.join("; "));
        }
      }
    }
    if (job.checks && job.checks.length > 0) {
      let verdict;
      try {
        const base = await ports.git(["merge-base", job.base, job.sha], job.repo);
        const numstat = await ports.git(["-c", "core.quotepath=off", "diff", "--numstat", "--no-renames", base, job.sha], job.repo);
        const patch = await ports.git(["-c", "core.quotepath=off", "diff", "-U0", "--no-renames", base, job.sha], job.repo);
        const lines = assertionLines(patch);
        verdict = refactorCheck({ checks: job.checks, numstat, removed: lines.removed, added: lines.added });
      } catch (error) {
        return finish(false, "could not check the refactor: " + errorText(error));
      }
      if (!verdict.ok) return finish(false, verdict.reason);
    }
    ports.fs.mkdirSync(path.dirname(checkout), { recursive: true });
    try {
      await ports.git(["-c", "core.longpaths=true", "worktree", "add", "--detach", checkout, job.sha], job.repo);
    } catch (error) {
      return finish(false, "could not make the checkout: " + errorText(error));
    }
    const deps = await installDeps(ports, job, checkout, commands, timeoutMs);
    if (deps) return finish(false, deps.reason);
    if (job.config.commands.some(isTestorchCommand)) {
      const dir = historyCacheDir(ports, job.repoKey || job.repo);
      history = { dir, seeded: seedHistory(ports, dir, checkout) };
    }
    let lintFailed = null;
    if (job.config.lint) {
      let files;
      try {
        const base = await ports.git(["merge-base", job.base, job.sha], job.repo);
        const names = await ports.git(["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", "--diff-filter=d", base, job.sha], job.repo);
        files = names.split(/\r?\n/).filter((line) => line.trim());
      } catch (error) {
        return finish(false, "could not list the story's changes for lint: " + errorText(error));
      }
      if (files.length > 0) {
        const ran = await runCommand(ports, job.config.lint + " " + files.map(shellQuote).join(" "), checkout, timeoutMs);
        const row = Object.assign({}, ran.row, { cmd: job.config.lint, kind: "lint", lintFiles: files.length });
        commands.push(row);
        if (ran.timedOut) return finish(false, "timed out after " + job.config.timeoutMinutes + " min");
        if (row.exit !== 0) lintFailed = job.config.lint + " exited with " + row.exit;
      }
    }
    for (const cmd of job.config.commands) {
      const startedMs = ports.now();
      const ran = await runCommand(ports, cmd, checkout, timeoutMs);
      commands.push(ran.row);
      if (ran.timedOut) return finish(false, "timed out after " + job.config.timeoutMinutes + " min");
      const read = isTestorchCommand(cmd) ? readTestorch(ports.fs, checkout, startedMs) : null;
      if (read) testorch = read;
      if (ran.row.exit !== 0) {
        // A readable result with root-cause groups names them; otherwise the exit code decides.
        if (read && ran.row.exit !== 2 && read.groups.length > 0) return finish(false, "\x60" + cmd + "\x60 failed: " + read.groups.length + (read.groups.length === 1 ? " root cause" : " root causes"));
        return finish(false, cmd + " exited with " + ran.row.exit);
      }
    }
    let proofFailed = null;
    // The "no ## Proof in the plan" text is matched in server/verify-gate.ts (NO_PROOF), which cannot be imported here: change both together.
    // The run-it proof: after the commands pass; undefined and "exempt" add no row, null is a plan without one.
    if (job.proof === null) {
      commands.push({ cmd: "proof", exit: 1, ms: 0, tail: "no ## Proof in the plan", kind: "proof" });
      proofFailed = "no ## Proof in the plan";
    } else if (job.proof && job.proof !== "exempt") {
      const ran = await runCommand(ports, job.proof.cmd, checkout, timeoutMs);
      commands.push(Object.assign({}, ran.row, { kind: "proof" }));
      if (ran.timedOut) return finish(false, "proof timed out after " + job.config.timeoutMinutes + " min");
      // Matched on the whole output: the saved tail keeps only the last lines.
      if (ran.row.exit !== 0) proofFailed = "proof " + job.proof.cmd + " exited with " + ran.row.exit;
      else if (ran.output.indexOf(job.proof.expect) < 0) proofFailed = "proof " + job.proof.cmd + " did not print: " + job.proof.expect;
    }
    if (lintFailed) return finish(false, lintFailed);
    if (proofFailed) return finish(false, proofFailed);
    return finish(true, null);
  } catch (error) {
    return finish(false, "verify could not run: " + errorText(error));
  }
}

// Removes a checkout: the node_modules link, the worktree, the folder (a Windows file lock can hold it a moment), the stale entry.
async function cleanupCheckout(ports, repo, checkout) {
  dropLink(ports, checkout);
  try { await ports.git(["worktree", "remove", "--force", checkout], repo); } catch (error) {}
  for (let attempt = 1; attempt <= RM_TRIES; attempt++) {
    try {
      ports.fs.rmSync(checkout, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt < RM_TRIES) await ports.sleep(RM_WAIT_MS);
    }
  }
  try { await ports.git(["worktree", "prune"], repo); } catch (error) {}
  return !ports.fs.existsSync(checkout);
}

// Removes ov/* and verify-jobs/* folders older than a day: what a runner that died left behind.
async function sweep(ports, repo) {
  const now = ports.now();
  for (const base of [path.join(ports.tmp, "ov"), jobsDir(ports)]) {
    let names = [];
    try { names = ports.fs.readdirSync(base); } catch (error) { continue; }
    for (const name of names) {
      const folder = path.join(base, name);
      try {
        if (now - ports.fs.statSync(folder).mtimeMs <= SWEEP_AGE_MS) continue;
        dropLink(ports, folder);
        ports.fs.rmSync(folder, { recursive: true, force: true });
      } catch (error) {}
    }
  }
  if (repo) {
    try { await ports.git(["worktree", "prune"], repo); } catch (error) {}
  }
}

// What the detached runner does with its argv job.
async function runJob(job) {
  return verifyCommit(job, realPorts({ home: job.home, tmp: job.tmp }));
}
`;

// What \`node -e\` runs: the program, then the job from argv[1].
export const VERIFY_RUNNER = `${VERIFY_PROGRAM}
runJob(JSON.parse(process.argv[1])).then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });`;

/** Everything the program does to the world. */
export type VerifyProgramPorts = {
  platform: string;
  arch: string;
  nodeVersion: string;
  pid: number;
  env: Record<string, string | undefined>;
  home: string;
  tmp: string;
  fs: typeof import("node:fs");
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Fires `wait` after `ms`; `cancel` stops it. */
  timer(ms: number): { wait: Promise<void>; cancel(): void };
  /** Runs git with `args` in `cwd`; resolves with trimmed stdout and rejects when git fails. */
  git(args: string[], cwd: string): Promise<string>;
  run(command: string, options: { cwd: string; env: Record<string, string | undefined>; detached: boolean }): { pid: number; output(): string; done: Promise<number> };
  execFile(file: string, args: string[]): void;
  kill(pid: number, signal: string): void;
};

export type VerifyProgram = {
  realPorts(overrides?: Partial<VerifyProgramPorts>): VerifyProgramPorts;
  verifyCommit(job: import("../shared/verify").VerifyRunJob, ports: VerifyProgramPorts): Promise<import("../shared/verify").VerifyResult>;
  cleanupCheckout(ports: VerifyProgramPorts, repo: string, checkout: string): Promise<boolean>;
  sweep(ports: VerifyProgramPorts, repo?: string): Promise<void>;
};

// The program's functions, loaded in-process (how the tests and the launcher run its logic).
export function loadVerifyProgram(requireFn: (id: string) => unknown): VerifyProgram {
  const mod = { exports: {} as VerifyProgram };
  new Function("require", "module", "process", `${VERIFY_PROGRAM}\nmodule.exports = { realPorts, verifyCommit, cleanupCheckout, sweep };`)(requireFn, mod, process);
  return mod.exports;
}
