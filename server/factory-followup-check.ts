import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FactorySlice } from "../shared/factory";
import { e2eBusyFor } from "./factory-e2e";
import { factoryDir, sliceDir, writeSliceState } from "./factory-layout";
import { alsoReport } from "./factory-report";
import { resolveSliceRepo } from "./factory-repo";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// Follow-up acceptance check. Opt-in per mission: `followup_check: on` in mission.md.
//
// A follow-up or split slice (`follow_up_of`, `split_of` or `kind: follow-up` in its state.md) can be met already by the
// time it leaves spec: its parent's PR merged and did the work. Before any seat starts, the follow-up's `accept_cmd` (its
// spec.md frontmatter) runs against the base head (origin/main of the slice's repo) in a temporary detached worktree,
// removed afterwards. Passing closes the slice `already-met` with no seat; failing, or no `accept_cmd`, starts it as before.
// The command runs detached, once per base head and command; the tick never waits on it.

const execFileAsync = promisify(execFile);
const BASE_BRANCH = "origin/main";
export const FOLLOWUP_CHECK_TIMEOUT_MS = 15 * 60_000;
export const FOLLOWUP_CHECK_RESULT = join("logs", "followup-check.json");
const MAX_RUNS = 2; // per base head: the first run and one more if it died

// `head` is the base head the tick saw; the runner fetches first and records the head it really checked.
export type FollowupCheckJob = { command: string; repo: string; base: string; head: string; result: string; timeoutMs: number };
export type FollowupCheckPorts = { run(job: FollowupCheckJob, log: string): number; alive(pid: number): boolean };

// Runs in a detached node: fetch, a detached worktree at the base head in the temp folder, the command there, the worktree
// removed, then `{ head, command, status: done, ok, tail }` to the result file. A setup failure is a failed check.
const RUNNER = `
const { exec, execFileSync } = require("node:child_process");
const { writeFileSync, renameSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const job = JSON.parse(process.argv[1]);
const git = (args) => execFileSync("git", args, { cwd: job.repo, encoding: "utf8", timeout: 120000, windowsHide: true }).trim();
const write = (ok, head, tail) => {
  const tmp = job.result + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify({ head, command: job.command, status: "done", ok, tail }, null, 2));
  renameSync(tmp, job.result);
};
const dir = join(tmpdir(), "factory-accept-" + process.pid + "-" + Date.now());
const cleanup = () => {
  try { git(["worktree", "remove", "--force", dir]); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  try { git(["worktree", "prune"]); } catch {}
};
let head = job.head;
try { git(["fetch", "--quiet", "origin"]); } catch {}
try {
  head = git(["rev-parse", job.base]);
  git(["worktree", "add", "--detach", dir, head]);
} catch (error) {
  cleanup();
  write(false, head, "could not make the base worktree: " + String(error && error.message || error));
  process.exit(0);
}
exec(job.command, { cwd: dir, timeout: job.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
  const tail = (String(stdout) + "\\n" + String(stderr)).split(/\\r?\\n/).filter((l) => l.trim()).slice(-20).join("\\n");
  cleanup();
  write(!error, head, tail);
});
`;

export const defaultFollowupCheckPorts: FollowupCheckPorts = {
  run(job, log) {
    mkdirSync(join(log, ".."), { recursive: true });
    const out = openSync(log, "a");
    try {
      const child = spawn(process.execPath, ["-e", RUNNER, JSON.stringify(job)], {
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
};

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

// Whether the slice is a follow-up or split slice of a mission that opted in.
export function followupCheckApplies(root: string, slice: FactorySlice): boolean {
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md")));
  if ((mission.followup_check ?? "").trim() !== "on") return false;
  const fields = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
  return Boolean((fields.follow_up_of ?? "").trim() || (fields.split_of ?? "").trim() || (fields.kind ?? "").trim() === "follow-up");
}

type Stored = { head?: string; command?: string; status?: string; ok?: boolean; pid?: number; started_at?: string; tail?: string };
function readResult(file: string): Stored | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Stored;
  } catch {
    return null;
  }
}
function writeResult(file: string, result: Stored): void {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(result, null, 2), "utf8");
  renameSync(tmp, file);
}

export type FollowupVerdict = { met: true; head: string; command: string } | { met: false; waiting?: string };

// Whether the follow-up's acceptance already holds at the base head. `waiting` while the command runs (or waits for the
// shared browser suite to free up); not met, with no `waiting`, when the check doesn't apply, can't run, or failed there.
export async function followupAcceptance(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "e2e" | "now"> & { followupCheck?: FollowupCheckPorts },
): Promise<FollowupVerdict> {
  if (!followupCheckApplies(root, slice)) return { met: false };
  const folder = sliceDir(root, slice.mission, slice.id);
  const stateFile = join(folder, "state.md");
  const fields = frontmatter(readText(stateFile));
  const command = (frontmatter(readText(join(folder, "spec.md"))).accept_cmd ?? "").trim();
  const repo = resolveSliceRepo(root, slice);
  let head = "";
  if (command && repo.ok) {
    try {
      head = (await execFileAsync("git", ["rev-parse", BASE_BRANCH], { cwd: repo.path, timeout: 60_000 })).stdout.trim();
    } catch {
    }
  }
  if (!command || !repo.ok || !head) {
    const why = !command ? "no accept_cmd in its spec.md" : !repo.ok ? "its repo cannot be used" : `no ${BASE_BRANCH} in its repo`;
    const note = `not checkable: ${why}`;
    if (fields.followup_check !== note) {
      console.log(`Slice ${slice.id}: acceptance not checkable (${why}); it starts as usual.`);
      writeFrontmatter(stateFile, { followup_check: note });
    }
    return { met: false };
  }
  const file = join(folder, FOLLOWUP_CHECK_RESULT);
  const stored = readResult(file);
  const mine = stored && stored.head === head && stored.command === command ? stored : null;
  if (mine?.status === "done") return mine.ok ? { met: true, head, command } : { met: false };
  const runner = ports.followupCheck ?? defaultFollowupCheckPorts;
  const now = (ports.now ?? Date.now)();
  const waiting = `checking its acceptance at ${BASE_BRANCH} ${head.slice(0, 7)} before any seat starts`;
  // A run in flight still names the command; its head may move when the runner's fetch finds a newer base.
  if (stored?.status === "running" && stored.command === command) {
    const started = Date.parse(stored.started_at ?? "");
    const stale = !runner.alive(stored.pid ?? 0) || !Number.isFinite(started) || now - started > FOLLOWUP_CHECK_TIMEOUT_MS + 60_000;
    if (!stale) return { met: false, waiting };
  }
  const runs = fields.followup_check_head === head ? Number(fields.followup_check_runs) || 0 : 0;
  if (runs >= MAX_RUNS) return { met: false };
  // A command that drives the browser shares the preview site with a full browser suite run: wait for it rather than collide.
  const busy = e2eBusyFor(root, slice, ports.e2e);
  if (busy) return { met: false, waiting: busy };
  writeFrontmatter(stateFile, { followup_check_head: head, followup_check_runs: String(runs + 1) });
  rmSync(file, { force: true });
  const job: FollowupCheckJob = { command, repo: repo.path, base: BASE_BRANCH, head, result: file, timeoutMs: FOLLOWUP_CHECK_TIMEOUT_MS };
  const pid = runner.run(job, join(folder, "logs", "followup-check.log"));
  if (!readResult(file)) writeResult(file, { head, command, status: "running", pid, started_at: new Date(now).toISOString() });
  return { met: false, waiting };
}

// The spec-phase step: a waiting result while the check runs, the closed slice when acceptance already holds at the base
// head, and null when the slice should start as usual.
export async function followupCheckGate(root: string, slice: FactorySlice, ports: TickPaseo): Promise<TickResult | null> {
  const verdict = await followupAcceptance(root, slice, { e2e: ports.e2e, now: ports.now, followupCheck: ports.followupCheck });
  if (!verdict.met) return verdict.waiting ? { kind: "waiting", slice: slice.id, why: verdict.waiting } : null;
  const { id, mission, state } = slice;
  const short = verdict.head.slice(0, 7);
  writeFrontmatter(join(sliceDir(root, mission, id), "state.md"), {
    verdict: "already-met",
    proven_head: verdict.head,
    followup_check: `already met at ${short}`,
  });
  writeSliceState(root, mission, id, { phase: "done", run: false, ready: "ci", seat: null, agent: null, idle_since: null });
  if (state.story && existsSync(state.story)) writeFrontmatter(state.story, { status: "already-met", agent: null });
  const line = `Slice ${id} closed already-met: \`${verdict.command}\` passes at ${BASE_BRANCH} ${short}, so no seat was started.`;
  await Promise.resolve()
    .then(() => ports.steer?.(line, mission))
    .catch(() => undefined);
  await alsoReport(ports, line, mission);
  return { kind: "advanced", slice: id, phase: "done" };
}
