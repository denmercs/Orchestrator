import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { preflightFailText, preflightProblems, preflightUrls } from "./factory-preflight";
import { alsoReport } from "./factory-report";
import type { TickPaseo } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { gh } from "./pr-checks";
import { applyFullSuiteReport, weeklyFullDue, type FullSuiteReport } from "./factory-e2e-full-schedule";

// The full browser (e2e) suite, run by the plugin as a plain background command: no agent waits on it and no usage is spent.
// Opt-in per mission, in mission.md:
//   e2e_ship: node scripts/run-e2e-ship-gate.mjs --watchdog   per-PR gate (smoke + story); posts e2e-local
//   e2e_full: node scripts/run-e2e-full.mjs                 full suite (nightly + every N merges); not per PR
//   e2e_full: npx playwright test        legacy: same command for ship and full when e2e_ship is omitted
//   e2e_cwd: quickpress-builder          where it runs, relative to the checkout (default: the checkout)
//   e2e_before: yarn build:builder       optional, run first at the checkout root (build, mount the preview site)
//   e2e_status: e2e-local                the GitHub commit status it posts (default e2e-local)
//   e2e_timeout_minutes: 90              a run older than this is treated as dead
//   e2e_watchdog_idle_minutes: 10         ship gate idle kill (passed as E2E_WATCHDOG_IDLE_MS)
//   e2e_merge_full_every: 5               queue e2e_full_suite on main after this many merges
//   e2e_full_weekly: Sun 23:00            weekly full suite (with e2e_full_tz, default America/Chicago)
//   e2e_nightly: 02:00                   legacy daily slot; omitted when using e2e_full_weekly only
//
// At ship the PR opens as a draft and the suite starts on its head commit while GitHub CI runs. The result is posted as a
// commit status, so the CI watch treats it like any check: pending keeps the PR from being green, a failure starts the Fix
// step with the failing tests. Any new head reruns it. A test that also failed in the last nightly run on main is not this
// story's regression: with only those failing, the status passes and says so. All browser tests share the preview site and
// its post, so one full run at a time per mission (`e2e.lock`), and no QA seat starts while it runs.

export type E2eConfig = {
  command: string;
  shipCommand: string;
  cwd: string;
  before: string;
  context: string;
  timeoutMs: number;
  nightly: string;
  fullWeekly: string;
  fullTz: string;
  watchdogIdleMs: number;
  mergeFullEvery: number;
};
export type E2eSummary = { passed: number; failed: number; flaky: number; skipped: number; failing: string[] };
export type E2eRun = { cwd: string; command: string; beforeCwd: string; before: string; log: string; exit: string; env?: Record<string, string> };
export type E2ePorts = {
  start(run: E2eRun): number;
  alive(pid: number): boolean;
  postStatus(cwd: string, sha: string, state: "pending" | "success" | "failure" | "error", context: string, description: string): Promise<void>;
  markReady(cwd: string, pr: string): Promise<void>;
  head(cwd: string): Promise<string>;
  // The tree hash of a commit (`git rev-parse <sha>^{tree}`), or "" when git can't answer. Used only with `evidence_check: on`.
  tree?(cwd: string, sha: string): Promise<string>;
};

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const missionFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "mission.md");

export function missionE2e(root: string, mission: string): E2eConfig | null {
  const meta = frontmatter(readText(missionFile(root, mission)));
  const fullSuite = (meta.e2e_full_suite ?? meta.e2e_full ?? "").trim();
  const full = (meta.e2e_full ?? "").trim();
  const ship = (meta.e2e_ship ?? full).trim();
  if ((!full && !ship && !fullSuite) || [full, ship, fullSuite].every((c) => c === "off")) return null;
  const minutes = Number(meta.e2e_timeout_minutes);
  const idleMin = Number(meta.e2e_watchdog_idle_minutes);
  const mergeEvery = Number(meta.e2e_merge_full_every);
  return {
    command: fullSuite || full || ship,
    shipCommand: ship || full,
    cwd: (meta.e2e_cwd ?? "").trim(),
    before: (meta.e2e_before ?? "").trim(),
    context: (meta.e2e_status ?? "").trim() || "e2e-local",
    timeoutMs: (Number.isFinite(minutes) && minutes > 0 ? minutes : 90) * 60_000,
    nightly: /^\d{1,2}:\d{2}$/.test((meta.e2e_nightly ?? "").trim()) ? meta.e2e_nightly!.trim() : "",
    fullWeekly: (meta.e2e_full_weekly ?? "").trim(),
    fullTz: (meta.e2e_full_tz ?? "America/Chicago").trim() || "America/Chicago",
    watchdogIdleMs: (Number.isFinite(idleMin) && idleMin > 0 ? idleMin : 10) * 60_000,
    mergeFullEvery: Number.isFinite(mergeEvery) && mergeEvery > 0 ? mergeEvery : 0,
  };
}

const scheduleFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "e2e-full-schedule.json");

type FullSchedule = { merges_since_full?: number; pending_full?: boolean };

export function readFullSchedule(root: string, mission: string): FullSchedule {
  try {
    return JSON.parse(readText(scheduleFile(root, mission))) as FullSchedule;
  } catch {
    return {};
  }
}

/** After a story merges, bump counter; when it hits e2e_merge_full_every, queue a full run on main. */
export function noteMergeForFullSuite(root: string, mission: string, every: number): void {
  if (every <= 0) return;
  const file = scheduleFile(root, mission);
  const prev = readFullSchedule(root, mission);
  const merges = (Number(prev.merges_since_full) || 0) + 1;
  const pending = merges >= every;
  writeFileSync(file, JSON.stringify({ merges_since_full: pending ? 0 : merges, pending_full: pending || prev.pending_full }, null, 2), "utf8");
}

export function shipE2eEnv(sliceFields: Record<string, string>, config: E2eConfig, log: string): Record<string, string> {
  const env: Record<string, string> = {
    E2E_WATCHDOG_IDLE_MS: String(config.watchdogIdleMs),
    E2E_SHIP_LOG: log,
  };
  const story = (sliceFields.e2e_story_specs ?? "").trim();
  if (story) env.E2E_STORY_SPECS = story;
  return env;
}

function shipCommand(config: E2eConfig, sliceFields: Record<string, string>): string {
  const base = config.shipCommand;
  const story = (sliceFields.e2e_story_specs ?? "").trim();
  if (!story) return base;
  const flags = story
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((spec) => `--story ${spec}`)
    .join(" ");
  return flags ? `${base} ${flags}` : base;
}

function writeShipStoryList(worktree: string, cwd: string, story: string) {
  const specs = story
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const file = join(worktree, cwd, "e2e", ".ship-story.list");
  if (!specs.length) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(join(worktree, cwd, "e2e"), { recursive: true });
  writeFileSync(file, `${specs.join("\n")}\n`, "utf8");
}

// Playwright's list reporter summary: the counts, and the failing tests as `file › title` (line and column dropped, so the
// same test matches across runs).
export function parseE2eLog(text: string): E2eSummary {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const countOf = (word: string) => Number(lines.map((line) => new RegExp(`^\\s*(\\d+) ${word}\\b`).exec(line)?.[1]).find(Boolean) ?? 0);
  const failing = new Set<string>();
  let inFailed = false;
  for (const line of lines) {
    if (/^\s*\d+ failed\s*$/.test(line)) {
      inFailed = true;
      continue;
    }
    if (inFailed && /^\s*\d+ (passed|skipped|flaky|did not run|interrupted)\b/.test(line)) inFailed = false;
    const header = /^\s+\d+\) \[[^\]]+\] › (.+?)\s*$/.exec(line)?.[1];
    const listed = inFailed ? /^\s+\[[^\]]+\] › (.+?)\s*$/.exec(line)?.[1] : undefined;
    const test = header ?? listed;
    if (test) failing.add(normalizeTest(test));
  }
  return { passed: countOf("passed"), failed: countOf("failed"), flaky: countOf("flaky"), skipped: countOf("skipped"), failing: [...failing] };
}

export const normalizeTest = (test: string) => test.replace(/\\/g, "/").replace(/:\d+:\d+(?= ›|$)/, "").replace(/\s+/g, " ").trim();

// The runner: a small detached Node process that runs `before` then the suite, appends both to the log, and writes the exit
// code to `exit` when done, so the tick can read the result after the plugin (or the PC) restarted.
const RUNNER = `const { spawnSync } = require("node:child_process"); const fs = require("node:fs");
const run = JSON.parse(process.argv[1]);
const out = fs.openSync(run.log, "a");
const baseEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", CI: "", E2E_HEADLESS: "true", ...(run.env || {}) };
const step = (cmd, cwd) => spawnSync(cmd, { cwd, shell: true, stdio: ["ignore", out, out], windowsHide: true, env: baseEnv }).status;
let code = run.before ? step(run.before, run.beforeCwd) : 0;
if (code === 0) code = step(run.command, run.cwd);
fs.writeFileSync(run.exit, String(code === null ? 1 : code));`;

export const defaultE2ePorts: E2ePorts = {
  start(run) {
    const child = spawn(process.execPath, ["-e", RUNNER, JSON.stringify(run)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CI: "", E2E_HEADLESS: "true" },
    });
    child.unref();
    return child.pid ?? 0;
  },
  alive(pid) {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as { code?: string }).code === "EPERM";
    }
  },
  async postStatus(cwd, sha, state, context, description) {
    await gh(["api", "-X", "POST", `repos/{owner}/{repo}/statuses/${sha}`, "-f", `state=${state}`, "-f", `context=${context}`, "-f", `description=${description.slice(0, 140)}`], cwd);
  },
  async markReady(cwd, pr) {
    await gh(["pr", "ready", pr], cwd);
  },
  async head(cwd) {
    const { execFileSync } = await import("node:child_process");
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  },
  async tree(cwd, sha) {
    const { execFileSync } = await import("node:child_process");
    const read = () => execFileSync("git", ["rev-parse", `${sha}^{tree}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();
    try {
      return read();
    } catch {
      // A head made on GitHub (a merge from the base branch) may not be in the worktree yet.
    }
    try {
      execFileSync("git", ["fetch", "-q", "origin", sha], { cwd, stdio: "ignore", timeout: 60_000 });
      return read();
    } catch {
      return "";
    }
  },
};

// One full run at a time per mission: the preview site and its post are shared.
type Lock = { owner: string; pid: number; started: string };
const lockFile = (root: string, mission: string) => join(factoryDir(root), "missions", mission, "e2e.lock");

export function suiteRunning(root: string, mission: string, e2e: Pick<E2ePorts, "alive"> = defaultE2ePorts): Lock | null {
  const file = lockFile(root, mission);
  if (!existsSync(file)) return null;
  try {
    const lock = JSON.parse(readText(file)) as Lock;
    if (e2e.alive(lock.pid)) return lock;
  } catch {}
  rmSync(file, { force: true });
  return null;
}

const takeLock = (root: string, mission: string, owner: string, pid: number, now: Date) =>
  writeFileSync(lockFile(root, mission), JSON.stringify({ owner, pid, started: now.toISOString() }), "utf8");
const dropLock = (root: string, mission: string, owner: string) => {
  const file = lockFile(root, mission);
  try {
    if ((JSON.parse(readText(file)) as Lock).owner === owner) rmSync(file, { force: true });
  } catch {}
};

// The tests the last nightly run on main saw failing: not a story's regression.
export function knownMainFailures(root: string, mission: string): Set<string> {
  try {
    const nightly = JSON.parse(readText(join(factoryDir(root), "missions", mission, "e2e-nightly.json"))) as { failing?: string[] };
    return new Set((nightly.failing ?? []).map(normalizeTest));
  } catch {
    return new Set();
  }
}

export type ShipSuite =
  | { state: "off" }
  | { state: "waiting" | "running"; why: string }
  | { state: "passed" | "failed"; why: string; report: string };

type Ports = Pick<TickPaseo, "steer" | "report" | "probe"> & { e2e?: E2ePorts; now?: () => number };

const short = (sha: string) => sha.slice(0, 8);

// The full suite for a ship slice's PR head. Starts it when this head has none, reads the result when it finished, reruns a
// run that died (PC asleep, plugin restarted). Posts the commit status each time it changes.
export async function shipSuite(root: string, slice: FactorySlice, ports: Ports, pr: { number: string; headSha: string }): Promise<ShipSuite> {
  const config = missionE2e(root, slice.mission);
  if (!config || !pr.headSha || !slice.state.worktree) return { state: "off" };
  const e2e = ports.e2e ?? defaultE2ePorts;
  const now = new Date((ports.now ?? Date.now)());
  const dir = sliceDir(root, slice.mission, slice.id);
  const stateFile = join(dir, "state.md");
  const fields = frontmatter(readText(stateFile));
  const owner = `${slice.id}@${pr.headSha}`;
  const worktree = slice.state.worktree;
  const cwd = config.cwd ? join(worktree, config.cwd) : worktree;

  if (fields.e2e_sha === pr.headSha) {
    if (fields.e2e_state === "passed" || fields.e2e_state === "failed") {
      return { state: fields.e2e_state, why: fields.e2e_summary ?? "", report: readText(join(dir, "logs", `e2e-${short(pr.headSha)}-failing.txt`)) };
    }
    if (fields.e2e_state === "failed-hang") {
      const hangReruns = Number(fields.e2e_hang_reruns) || 0;
      if (hangReruns < 1) {
        dropLock(root, slice.mission, owner);
        writeFrontmatter(stateFile, { e2e_hang_reruns: "1", e2e_state: null, e2e_pid: null, e2e_summary: null });
      } else {
        const why = fields.e2e_summary ?? "ship e2e hung twice (watchdog)";
        return { state: "failed", why, report: why };
      }
    }
    const log = join(dir, "logs", fields.e2e_log || `e2e-${short(pr.headSha)}.log`);
    if (existsSync(`${log}.exit`)) {
      dropLock(root, slice.mission, owner);
      return finishShipSuite(root, slice, e2e, config, pr, log, worktree);
    }
    const started = Date.parse(fields.e2e_started ?? "");
    const dead = !e2e.alive(Number(fields.e2e_pid)) || !Number.isFinite(started) || now.getTime() - started > config.timeoutMs;
    if (!dead) return { state: "running", why: `the full suite is running on ${short(pr.headSha)}` };
    dropLock(root, slice.mission, owner);
    const hangExit = existsSync(`${log}.exit`) && readText(`${log}.exit`).trim() === "124";
    if (hangExit) {
      writeFrontmatter(stateFile, { e2e_state: "failed-hang", e2e_summary: "watchdog hang (exit 124); harness setup, not a fix round", e2e_pid: null });
      return { state: "waiting", why: "ship e2e hung (watchdog); one restart if allowed" };
    }
    // Rerun a dead run, twice at most; then it fails and the manager hears.
    const reruns = Number(fields.e2e_reruns) || 0;
    if (reruns >= 2) {
      const why = `the full suite did not finish on ${short(pr.headSha)} after ${reruns + 1} tries`;
      writeFrontmatter(stateFile, { e2e_state: "failed", e2e_summary: why });
      await e2e.postStatus(worktree, pr.headSha, "error", config.context, why).catch(() => undefined);
      const line = `Slice ${slice.id}: ${why} (PC asleep, plugin restarted, or the run hangs). See logs/${fields.e2e_log}.`;
      await ports.steer?.(line, slice.mission);
      await alsoReport(ports, line, slice.mission);
      return { state: "failed", why, report: why };
    }
    writeFrontmatter(stateFile, { e2e_reruns: String(reruns + 1), e2e_state: null });
  } else if (fields.e2e_sha) {
    // With `evidence_check: on`, a new head with the same tree as the last finished run (a merge-only change) keeps its result.
    const carried = await sameTreeResult(root, slice, e2e, config, pr, fields, worktree);
    if (carried) return carried;
    // A new head: last head's result no longer applies.
    dropLock(root, slice.mission, `${slice.id}@${fields.e2e_sha}`);
    writeFrontmatter(stateFile, { e2e_sha: null, e2e_state: null, e2e_reruns: null, e2e_summary: null, e2e_pid: null, e2e_tree: null });
  }

  const busy = suiteRunning(root, slice.mission, e2e);
  if (busy) return { state: "waiting", why: `another full suite run (${busy.owner}) is using the preview site` };
  const problems = await preflightProblems(preflightUrls(root, slice), ports.probe, preflightFailText(root, slice));
  if (problems.length) return { state: "waiting", why: `setup check failed before the full suite: ${problems.join("; ")}` };
  const logName = `e2e-${short(pr.headSha)}.log`;
  mkdirSync(join(dir, "logs"), { recursive: true });
  const log = join(dir, "logs", logName);
  rmSync(`${log}.exit`, { force: true });
  writeFileSync(log, `ship e2e gate on ${pr.headSha}, ${now.toISOString()}\n`, "utf8");
  writeShipStoryList(worktree, config.cwd || "", (fields.e2e_story_specs ?? "").trim());
  const command = shipCommand(config, fields);
  const pid = e2e.start({
    cwd,
    command,
    beforeCwd: worktree,
    before: config.before,
    log,
    exit: `${log}.exit`,
    env: shipE2eEnv(fields, config, log),
  });
  takeLock(root, slice.mission, owner, pid, now);
  const tree = sameTreeOn(root, slice.mission) ? await treeOf(e2e, worktree, pr.headSha) : "";
  writeFrontmatter(stateFile, { e2e_sha: pr.headSha, e2e_state: "running", e2e_pid: String(pid), e2e_started: now.toISOString(), e2e_log: logName, ...(tree ? { e2e_tree: tree } : {}) });
  await e2e.postStatus(worktree, pr.headSha, "pending", config.context, "ship smoke+story e2e running locally").catch(() => undefined);
  return { state: "running", why: `the ship e2e gate started on ${short(pr.headSha)}` };
}

// `evidence_check: on` in mission.md (read here, not through factory-evidence, which imports this module).
const sameTreeOn = (root: string, mission: string) => (frontmatter(readText(missionFile(root, mission))).evidence_check ?? "").trim() === "on";
const treeOf = (e2e: E2ePorts, cwd: string, sha: string) => (e2e.tree ? e2e.tree(cwd, sha).catch(() => "") : Promise.resolve(""));

// A finished run's result carried to a new PR head whose tree is the same (`git rev-parse <sha>^{tree}`): identical files,
// so the suite would test the same thing. The result moves to the new head (state, report, commit status). Null when the
// mission hasn't opted in, the last run didn't finish, or the trees differ.
async function sameTreeResult(
  root: string,
  slice: FactorySlice,
  e2e: E2ePorts,
  config: E2eConfig,
  pr: { number: string; headSha: string },
  fields: Record<string, string>,
  worktree: string,
): Promise<ShipSuite | null> {
  const state = fields.e2e_state;
  const was = (fields.e2e_sha ?? "").trim();
  const tree = (fields.e2e_tree ?? "").trim();
  if (!sameTreeOn(root, slice.mission) || !tree || !was || (state !== "passed" && state !== "failed")) return null;
  if ((await treeOf(e2e, worktree, pr.headSha)) !== tree) return null;
  const dir = sliceDir(root, slice.mission, slice.id);
  const report = readText(join(dir, "logs", `e2e-${short(was)}-failing.txt`));
  mkdirSync(join(dir, "logs"), { recursive: true });
  writeFileSync(join(dir, "logs", `e2e-${short(pr.headSha)}-failing.txt`), report, "utf8");
  const summary = (fields.e2e_summary ?? "").replace(/ \(same tree as \w+; not rerun\)$/, "");
  const why = `${summary} (same tree as ${short(was)}; not rerun)`.trim();
  writeFrontmatter(join(dir, "state.md"), { e2e_sha: pr.headSha, e2e_summary: why, e2e_reruns: null, e2e_pid: null });
  await e2e.postStatus(worktree, pr.headSha, state === "passed" ? "success" : "failure", config.context, why).catch(() => undefined);
  return { state, why, report };
}

async function finishShipSuite(
  root: string,
  slice: FactorySlice,
  e2e: E2ePorts,
  config: E2eConfig,
  pr: { number: string; headSha: string },
  log: string,
  worktree: string,
): Promise<ShipSuite> {
  const dir = sliceDir(root, slice.mission, slice.id);
  const code = readText(`${log}.exit`).trim();
  if (code === "124") {
    const why = "watchdog: no new test output (hang); not a story fix round";
    writeFrontmatter(join(dir, "state.md"), { e2e_state: "failed-hang", e2e_summary: why, e2e_pid: null });
    await e2e.postStatus(worktree, pr.headSha, "error", config.context, why).catch(() => undefined);
    return { state: "waiting", why: `${why}; restarting once` };
  }
  const summary = parseE2eLog(readText(log));
  const known = knownMainFailures(root, slice.mission);
  const fresh = summary.failing.filter((test) => !known.has(test));
  const alsoOnMain = summary.failing.filter((test) => known.has(test));
  const crashed = code !== "0" && summary.failing.length === 0;
  const passed = code === "0" || (!crashed && fresh.length === 0);
  const mainNote = alsoOnMain.length ? `; ${alsoOnMain.length} already failing on main` : "";
  const why = crashed
    ? `the suite exited ${code || "?"} with no failing test listed; see logs/${log.split(/[\\/]/).pop()}`
    : passed
      ? `${summary.passed} passed${summary.flaky ? `, ${summary.flaky} flaky` : ""}${mainNote}`
      : `${fresh.length} failed, ${summary.passed} passed${mainNote}`;
  const report = [
    ...(fresh.length ? ["Failing in the full browser suite (new on this branch):", ...fresh.map((test) => `- ${test}`)] : []),
    ...(alsoOnMain.length ? ["Also failing on main in the last nightly run (not this story's; do not fix here):", ...alsoOnMain.map((test) => `- ${test}`)] : []),
    ...(crashed ? [why] : []),
  ].join("\n");
  writeFileSync(join(dir, "logs", `e2e-${short(pr.headSha)}-failing.txt`), `${report}\n`, "utf8");
  writeFrontmatter(join(dir, "state.md"), { e2e_state: passed ? "passed" : "failed", e2e_summary: why, e2e_pid: null });
  await e2e.postStatus(worktree, pr.headSha, passed ? "success" : "failure", config.context, why).catch(() => undefined);
  return { state: passed ? "passed" : "failed", why, report };
}

// Scheduled full suite on main: every `e2e_merge_full_every` merges and/or `e2e_full_weekly` (e.g. Sun 23:00 CST).
// No fail-fast in the runner; baseline vs new failures → one fix slice + separate baseline backlog. Story queue is not blocked between runs.
export async function nightlySuite(root: string, mission: string, repo: string, ports: Ports): Promise<string | null> {
  const config = missionE2e(root, mission);
  if ((!config?.fullWeekly && !config?.nightly && !config?.mergeFullEvery) || !repo || !existsSync(repo)) return null;
  const e2e = ports.e2e ?? defaultE2ePorts;
  const now = new Date((ports.now ?? Date.now)());
  const file = join(factoryDir(root), "missions", mission, "e2e-nightly.json");
  const dir = join(factoryDir(root), "missions", mission, "logs");
  type RunState = {
    date?: string;
    state?: string;
    pid?: number;
    started?: string;
    log?: string;
    sha?: string;
    failing?: string[];
    summary?: string;
    last_weekly_key?: string;
    report?: string;
  };
  let run: RunState = {};
  try {
    run = JSON.parse(readText(file)) as RunState;
  } catch {}
  const today = localDate(now);
  const owner = `full@${today}`;

  const finishRun = async () => {
    dropLock(root, mission, owner);
    const logText = readText(run.log!);
    const summary = parseE2eLog(logText);
    let report: FullSuiteReport = { failing: summary.failing };
    const reportFile = run.report ?? (run.log ? join(run.log.replace(/\.log$/, "-report.json")) : "");
    if (reportFile && existsSync(reportFile)) {
      try {
        report = JSON.parse(readText(reportFile)) as FullSuiteReport;
      } catch {}
    }
    if (!report.failing?.length && summary.failing.length) report = { ...report, failing: summary.failing };
    const why = `${summary.failed} failed, ${summary.passed} passed`;
    writeFileSync(file, JSON.stringify({ ...run, state: "done", failing: report.failing ?? summary.failing, summary: why }, null, 2), "utf8");
    const line = applyFullSuiteReport(root, mission, run.sha ?? "", report, why);
    await ports.steer?.(line, mission);
    await alsoReport(ports, line, mission);
    return line;
  };

  if (run.state === "running" && run.log) {
    if (existsSync(`${run.log}.exit`)) return finishRun();
    const started = Date.parse(run.started ?? "");
    if (e2e.alive(Number(run.pid)) && Number.isFinite(started) && now.getTime() - started <= config.timeoutMs) return null;
    dropLock(root, mission, owner);
    writeFileSync(file, JSON.stringify({ ...run, state: "died" }, null, 2), "utf8");
    return null;
  }

  const schedule = readFullSchedule(root, mission);
  const dueMerge = Boolean(schedule.pending_full);
  let dueWeekly = config.fullWeekly ? weeklyFullDue(config.fullWeekly, config.fullTz, now, run.last_weekly_key) : false;
  let dueNightly = false;
  if (!dueMerge && !dueWeekly && config.nightly) {
    const [hour, minute] = config.nightly.split(":").map(Number);
    dueNightly = now.getHours() * 60 + now.getMinutes() >= hour! * 60 + minute! && run.date !== today;
  }
  if (suiteRunning(root, mission, e2e)) return null;
  if (!dueMerge && !dueWeekly && !dueNightly) return null;

  mkdirSync(dir, { recursive: true });
  const log = join(dir, `e2e-full-${today}.log`);
  const reportOut = join(dir, `e2e-full-${today}-report.json`);
  rmSync(`${log}.exit`, { force: true });
  writeFileSync(log, `scheduled full suite, ${now.toISOString()}\n`, "utf8");
  const sha = await e2e.head(repo).catch(() => "");
  const fullCommand = config.command.includes("--watchdog") ? config.command : `${config.command} --watchdog`;
  const baselinePath = file.replace(/\\/g, "/");
  const pid = e2e.start({
    cwd: config.cwd ? join(repo, config.cwd) : repo,
    command: fullCommand,
    beforeCwd: repo,
    before: config.before,
    log,
    exit: `${log}.exit`,
    env: {
      E2E_WATCHDOG_IDLE_MS: String(config.watchdogIdleMs),
      E2E_FULL_LOG: log,
      E2E_FULL_REPORT: reportOut,
      E2E_FULL_BASELINE: baselinePath,
    },
  });
  takeLock(root, mission, owner, pid, now);
  const weekKey = config.fullWeekly ? `${now.getFullYear()}-W${localWeek(now, config.fullTz)}` : undefined;
  writeFileSync(
    file,
    JSON.stringify(
      { ...run, date: today, state: "running", pid, started: now.toISOString(), log, sha, report: reportOut, last_weekly_key: dueWeekly ? weekKey : run.last_weekly_key },
      null,
      2,
    ),
    "utf8",
  );
  if (dueMerge) {
    writeFileSync(scheduleFile(root, mission), JSON.stringify({ merges_since_full: 0, pending_full: false }, null, 2), "utf8");
  }
  return null;
}

const localWeek = (date: Date, tz: string) => {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  const d = new Date(`${fmt}T12:00:00Z`);
  const onejan = new Date(d.getUTCFullYear(), 0, 1);
  return String(Math.ceil(((d.getTime() - onejan.getTime()) / 86400000 + onejan.getUTCDay() + 1) / 7)).padStart(2, "0");
};

const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

// Whether a slice's seats should wait because a full run holds the shared preview site.
export function e2eBusyFor(root: string, slice: FactorySlice, e2e?: Pick<E2ePorts, "alive">): string | null {
  if (!missionE2e(root, slice.mission)) return null;
  const lock = suiteRunning(root, slice.mission, e2e);
  return lock ? `a full browser suite run (${lock.owner}) is using the preview site` : null;
}
