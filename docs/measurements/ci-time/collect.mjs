// Collector for the CI-time report: pure helpers plus a CLI that writes snapshot.json (numbers only).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Successful runs grouped by the UTC day they started; run time is start to last update.
export function runTrend(runs) {
  const byDay = new Map();
  const leftOut = {};
  for (const r of runs) {
    if (r.conclusion !== "success") {
      if (r.conclusion) leftOut[r.conclusion] = (leftOut[r.conclusion] ?? 0) + 1;
      continue;
    }
    const day = r.startedAt.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), seconds(r.startedAt, r.updatedAt)]);
  }
  const days = [...byDay.keys()].sort().map((day) => {
    const times = byDay.get(day);
    return { day, count: times.length, medianSeconds: median(times), meanSeconds: times.reduce((a, b) => a + b, 0) / times.length };
  });
  return { days, leftOut };
}

// Seconds per step of the first job, plus how long the run waited before the job started.
export function stepSplit(jobs, runCreatedAt) {
  const [job] = jobs;
  const steps = {};
  for (const s of job.steps) if (s.startedAt && s.completedAt) steps[s.name] = seconds(s.startedAt, s.completedAt);
  return { queueSeconds: seconds(runCreatedAt, job.startedAt), steps };
}

// Median of several step splits: queue and every step by name, over the splits that have that step.
export function medianSplit(splits) {
  const names = [...new Set(splits.flatMap((s) => Object.keys(s.steps)))];
  const steps = {};
  for (const n of names) steps[n] = median(splits.filter((s) => n in s.steps).map((s) => s.steps[n]));
  return { runs: splits.length, queueSeconds: median(splits.map((s) => s.queueSeconds)), steps };
}

// Per-file seconds at the baseline and at HEAD ({ file: seconds }); biggest growth first.
export function growth(baseTimes, headTimes) {
  const files = new Set([...Object.keys(baseTimes), ...Object.keys(headTimes)]);
  return [...files]
    .map((file) => {
      const baseSeconds = baseTimes[file] ?? 0;
      const headSeconds = headTimes[file] ?? 0;
      return { file, baseSeconds, headSeconds, addedSeconds: headSeconds - baseSeconds };
    })
    .sort((a, b) => b.addedSeconds - a.addedSeconds || (a.file < b.file ? -1 : 1));
}

// Growth rows rolled up by top-level folder.
export function byArea(rows) {
  const areas = new Map();
  for (const r of rows) {
    const area = r.file.includes("/") ? `${r.file.split("/")[0]}/` : "(root)";
    const a = areas.get(area) ?? { area, files: 0, baseSeconds: 0, headSeconds: 0, addedSeconds: 0 };
    a.files += 1;
    a.baseSeconds += r.baseSeconds;
    a.headSeconds += r.headSeconds;
    a.addedSeconds += r.addedSeconds;
    areas.set(area, a);
  }
  return [...areas.values()].sort((a, b) => b.addedSeconds - a.addedSeconds || (a.area < b.area ? -1 : 1));
}

// ---- CLI: gh runs, then the reporter at HEAD and at the baseline in a temporary worktree ----
const BASELINE = "0c986eb"; // last origin/main commit on 2026-12-08 (CST); 2026-12-09 05:52 UTC
const BASELINE_DAY = "2026-12-08";
const STEP_RUNS_PER_DAY = 9; // latest successful main runs of a day whose steps are fetched and medianed
const here = dirname(fileURLToPath(import.meta.url));
const REPORTER = join(here, "file-times-reporter.mjs");
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, shell: process.platform === "win32" && cmd === "npm" });

// Runs the whole suite under the file-times reporter in `cwd`; returns { "rel/path": seconds } and the pass count.
function fileTimes(cwd) {
  const out = join(mkdtempSync(join(tmpdir(), "ci-time-")), "times.jsonl");
  try {
    run(process.execPath, ["--import", "./test-support/register.mjs", "--test", "--test-concurrency=2", "--test-timeout=120000", `--test-reporter=${pathToFileURL(REPORTER).href}`, `--test-reporter-destination=${out}`], cwd);
  } catch (err) {
    console.error(`suite had failures in ${cwd}; times still recorded`);
  }
  const times = {};
  let tests = 0;
  for (const line of readFileSync(out, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    times[relative(cwd, r.file).split("\\").join("/")] = Math.round(r.durationMs) / 1000;
    tests += r.tests;
  }
  return { times, tests };
}

async function main() {
  const repo = resolve(run("git", ["rev-parse", "--show-toplevel"], here).trim());
  const gh = (args) => JSON.parse(run("gh", args, repo));
  const runs = gh(["run", "list", "--workflow", "CI", "--limit", "1000", "--json", "databaseId,createdAt,startedAt,updatedAt,conclusion,event,headBranch"]);
  const mainRuns = runs.filter((r) => r.conclusion === "success" && r.headBranch === "main" && r.startedAt).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const split = (r) => stepSplit(gh(["run", "view", String(r.databaseId), "--json", "jobs"]).jobs, r.createdAt);
  const daySplit = (day) => {
    const picked = mainRuns.filter((r) => r.startedAt.slice(0, 10) === day).slice(-STEP_RUNS_PER_DAY);
    if (!picked.length) throw new Error(`no successful main CI run on ${day}; cannot build the step split`);
    return { day, ...medianSplit(picked.map(split)) };
  };
  const steps = { old: daySplit(BASELINE_DAY), new: daySplit(mainRuns.at(-1).startedAt.slice(0, 10)) };
  const file = join(here, "snapshot.json");
  const kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const write = (snap) => writeFileSync(file, `${JSON.stringify(snap, null, 2)}\n`);
  if (process.argv.includes("--steps-only")) {
    // refresh the run trend and step split from gh; keep file times and test counts from the last full measure
    write({ ...kept, trend: runTrend(runs), stepSplit: steps });
    return;
  }

  const head = fileTimes(repo);
  const tmp = mkdtempSync(join(tmpdir(), "ci-time-base-"));
  const base = join(tmp, "wt");
  run("git", ["worktree", "add", "--detach", base, BASELINE], repo);
  let baseResult;
  try {
    run("npm", ["ci"], base);
    baseResult = fileTimes(base);
  } finally {
    run("git", ["worktree", "remove", "--force", base], repo);
    rmSync(tmp, { recursive: true, force: true });
  }
  const rows = growth(baseResult.times, head.times);
  const snapshot = {
    baselineCommit: BASELINE,
    headCommit: run("git", ["rev-parse", "--short", "HEAD"], repo).trim(),
    measuredOn: process.platform,
    trend: runTrend(runs),
    stepSplit: steps,
    tests: { base: baseResult.tests, head: head.tests },
    slowest: Object.entries(head.times).map(([file, seconds]) => ({ file, seconds })).sort((a, b) => b.seconds - a.seconds).slice(0, 15),
    growth: rows.slice(0, 15),
    areas: byArea(rows),
  };
  // candidates, justification and after are written by hand; a re-measure must not drop them
  write({ ...snapshot, justification: kept.justification, candidates: kept.candidates, after: kept.after });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
