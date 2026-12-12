// Verify one commit in a clean checkout. `verifyCommit` is the whole run as one function over injected ports (the program in
// verify-program.ts); `startVerify` runs it in a detached node runner that survives a plugin reload, and `readVerify` /
// `finishVerify` follow it. Job folder: <home>/.orchestrator/verify-jobs/<jobId>/ { job.json, result.json, runner.log }.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { VerifyJob, VerifyResult, VerifyRunJob, VerifyState } from "../shared/verify";
import { writeCoverageSnapshot } from "./coverage-snapshot";
import { VERIFY_RUNNER, loadVerifyProgram, type VerifyProgram, type VerifyProgramPorts } from "./verify-program";

let loaded: VerifyProgram | null = null;
const program = (): VerifyProgram => (loaded ??= loadVerifyProgram(createRequire(join(process.cwd(), "package.json"))));

/** The real side effects the runner uses; `overrides` replaces any of them. */
export const realVerifyPorts = (overrides?: Partial<VerifyProgramPorts>): VerifyProgramPorts => program().realPorts(overrides);

/** Proves `job.sha` in a fresh checkout and writes result.json; never throws. The checkout stays until `finishVerify`. */
export const verifyCommit = (job: VerifyRunJob, ports: VerifyProgramPorts = realVerifyPorts({ home: job.home, tmp: job.tmp })): Promise<VerifyResult> => program().verifyCommit(job, ports);

/** What starting, reading and finishing a run touch outside the program: the folders, the clock, the detached spawn, the pid check. */
export type VerifyLauncherPorts = {
  home: string;
  tmp: string;
  now(): number;
  /** Starts the detached runner for the job and returns its pid. */
  spawn(job: VerifyRunJob, log: string): number;
  alive(pid: number): boolean;
};

export function realLauncherPorts(overrides?: Partial<VerifyLauncherPorts>): VerifyLauncherPorts {
  return {
    home: homedir(),
    tmp: tmpdir(),
    now: () => Date.now(),
    spawn(job, log) {
      mkdirSync(join(log, ".."), { recursive: true });
      const out = openSync(log, "a");
      try {
        const child = spawn(process.execPath, ["-e", VERIFY_RUNNER, JSON.stringify(job)], {
          detached: true,
          stdio: ["ignore", out, out],
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        child.unref();
        return child.pid ?? 0;
      } finally {
        closeSync(out);
      }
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
    ...overrides,
  };
}

type StoredJob = VerifyRunJob & { checkout: string; pid: number; startedAt: string };

const jobsDir = (home: string) => join(home, ".orchestrator", "verify-jobs");
const jobDir = (home: string, jobId: string) => join(jobsDir(home), jobId);
const programPorts = (ports: VerifyLauncherPorts) => realVerifyPorts({ home: ports.home, tmp: ports.tmp, now: ports.now });
const plainId = (jobId: string) => /^[A-Za-z0-9_-]+$/.test(jobId);

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

const sameRepo = (a: string, b: string) => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

/** True while the runners alive for this repo key, with no result yet, number as many as the repo's `parallel` allows. */
function repoBusy(key: string, limit: number, ports: VerifyLauncherPorts): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(jobsDir(ports.home));
  } catch {
    return false;
  }
  const live = names.filter((name) => {
    const job = readJson<StoredJob>(join(jobDir(ports.home, name), "job.json"));
    return Boolean(job && sameRepo(job.repoKey ?? job.repo, key) && !existsSync(join(jobDir(ports.home, name), "result.json")) && ports.alive(job.pid));
  });
  return live.length >= limit;
}

/** Sweeps old leftovers, then starts the runner. `{ queued: true }` when this repo already has a run going: ask again next tick. */
export async function startVerify(job: VerifyJob, ports: VerifyLauncherPorts = realLauncherPorts()): Promise<{ jobId: string } | { queued: true }> {
  await program().sweep(programPorts(ports), job.repo);
  if (repoBusy(job.repoKey ?? job.repo, job.config.parallel ?? 1, ports)) return { queued: true };
  const short = job.sha.slice(0, 12);
  let n = 1;
  while (existsSync(join(ports.tmp, "ov", `${short}-${n}`)) || existsSync(jobDir(ports.home, `${short}-${n}`))) n++;
  const jobId = `${short}-${n}`;
  const run: VerifyRunJob = { ...job, jobId, home: ports.home, tmp: ports.tmp };
  const dir = jobDir(ports.home, jobId);
  mkdirSync(dir, { recursive: true });
  const pid = ports.spawn(run, join(dir, "runner.log"));
  const stored: StoredJob = { ...run, checkout: join(ports.tmp, "ov", jobId), pid, startedAt: new Date(ports.now()).toISOString() };
  writeFileSync(join(dir, "job.json"), `${JSON.stringify(stored, null, 2)}\n`, "utf8");
  return { jobId };
}

/** Running while the runner lives, done with its result, lost when it died without one (or the job is unknown). */
export function readVerify(jobId: string, ports: VerifyLauncherPorts = realLauncherPorts()): VerifyState {
  if (!plainId(jobId)) return { state: "lost" };
  const result = readJson<VerifyResult>(join(jobDir(ports.home, jobId), "result.json"));
  if (result) return { state: "done", result };
  const job = readJson<StoredJob>(join(jobDir(ports.home, jobId), "job.json"));
  if (job && ports.alive(job.pid)) return { state: "running" };
  // The runner may have written its result and exited between the two reads above.
  const late = readJson<VerifyResult>(join(jobDir(ports.home, jobId), "result.json"));
  return late ? { state: "done", result: late } : { state: "lost" };
}

/** Removes the run's checkout and its job folder; call it once the result has been taken in. */
export async function finishVerify(jobId: string, ports: VerifyLauncherPorts = realLauncherPorts()): Promise<void> {
  if (!plainId(jobId)) return;
  const dir = jobDir(ports.home, jobId);
  const job = readJson<StoredJob>(join(dir, "job.json"));
  if (job) await program().cleanupCheckout(programPorts(ports), job.repo, job.checkout);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A file lock can hold the folder for a moment; the next start's sweep takes it.
  }
}

/** The job's checkout folder, read from its job.json; null when the job is unknown or the file is unreadable. */
export function verifyCheckout(jobId: string, ports: VerifyLauncherPorts = realLauncherPorts()): string | null {
  if (!plainId(jobId)) return null;
  return readJson<StoredJob>(join(jobDir(ports.home, jobId), "job.json"))?.checkout ?? null;
}

/** Writes the story's coverage snapshot from the job's verify checkout; returns its path relative to the initiative folder, or null. */
export async function snapshotFromJob(jobId: string, opts: { initiativeDir: string; storyId: string; base: string | null }, ports: VerifyLauncherPorts = realLauncherPorts()): Promise<string | null> {
  const checkout = verifyCheckout(jobId, ports);
  if (checkout === null || !existsSync(checkout)) return null;
  await writeCoverageSnapshot({ ...opts, checkout });
  return `coverage/${opts.storyId}.json`;
}
