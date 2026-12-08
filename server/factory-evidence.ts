import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FactorySlice } from "../shared/factory";
import { e2eBusyFor } from "./factory-e2e";
import { factoryDir, sliceDir } from "./factory-layout";
import type { TickPaseo, TickResult } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// Worktree evidence. Opt-in per mission: `evidence_check: on` and an `evidence_cmd` (the slice's story specs) in mission.md.
//
// A builder seat can die or stall after its work is done and committed, before it writes `build-done`. Restarting it redoes
// proven work and spends the restart cap. Before a build seat is replaced, the worktree is checked instead: commits ahead
// of its base, a clean tree (`.harness/` aside) and `evidence_cmd` passing at that head. When all three hold, the slice
// records `build-done (from evidence ...)` in proof.md and goes on through the usual build gate, with no new seat. Anything
// less replaces the seat as before. The command runs detached, once per head; the tick never waits on it.

const execFileAsync = promisify(execFile);
const BASE_BRANCH = "origin/main";
export const EVIDENCE_TIMEOUT_MS = 15 * 60_000;
export const EVIDENCE_RESULT = join("logs", "evidence.json");
const MAX_RUNS = 2; // per head: the first run and one more if it died

export type EvidenceJob = { command: string; cwd: string; head: string; result: string; timeoutMs: number };
export type EvidencePorts = { run(job: EvidenceJob, log: string): number; alive(pid: number): boolean };

// Runs in a detached node: the command in the worktree, then `{ head, command, status: done, ok, tail }` to the result file.
const RUNNER = `
const { exec } = require("node:child_process");
const { writeFileSync, renameSync } = require("node:fs");
const job = JSON.parse(process.argv[1]);
exec(job.command, { cwd: job.cwd, timeout: job.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
  const tail = (String(stdout) + "\\n" + String(stderr)).split(/\\r?\\n/).filter((l) => l.trim()).slice(-20).join("\\n");
  const tmp = job.result + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify({ head: job.head, command: job.command, status: "done", ok: !error, tail }, null, 2));
  renameSync(tmp, job.result);
});
`;

export const defaultEvidencePorts: EvidencePorts = {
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
const missionMeta = (root: string, mission: string) => frontmatter(readText(join(factoryDir(root), "missions", mission, "mission.md")));

// Whether the mission opted in to `evidence_check: on`. Besides the build evidence above, it turns on the same-head skips:
// a QA or review verdict already recorded for the current head is not run again, and a ship e2e result carries over to a
// head with the same tree.
export function evidenceCheckOn(root: string, mission: string): boolean {
  return (missionMeta(root, mission).evidence_check ?? "").trim() === "on";
}

export function evidenceCommand(root: string, mission: string): string | null {
  if (!evidenceCheckOn(root, mission)) return null;
  return (missionMeta(root, mission).evidence_cmd ?? "").trim() || null;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export type WorktreeFacts = { head: string; ahead: number; clean: boolean };

// The worktree's head, its commits over the merge base with origin/main, and whether it has changes outside `.harness/`.
// Null when git can't answer (no base, not a checkout).
export async function worktreeFacts(worktree: string): Promise<WorktreeFacts | null> {
  try {
    const head = (await git(worktree, ["rev-parse", "HEAD"])).trim();
    const base = (await git(worktree, ["merge-base", "HEAD", BASE_BRANCH])).trim();
    const ahead = Number((await git(worktree, ["rev-list", "--count", `${base}..HEAD`])).trim()) || 0;
    const dirty = (await git(worktree, ["status", "--porcelain", "--untracked-files=all"]))
      .split(/\r?\n/)
      .map((line) => line.slice(3).replace(/^"|"$/g, ""))
      .filter((path) => path && !path.startsWith(".harness/"));
    return { head, ahead, clean: !dirty.length };
  } catch {
    return null;
  }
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

export type EvidenceVerdict = { proven: true; facts: WorktreeFacts } | { proven: false; waiting?: string };

// Whether the build slice's worktree proves its build is done. `waiting` while the command runs (or waits for the shared
// browser suite to free up); not proven, with no `waiting`, when the mission hasn't opted in, the tree has no commits or
// uncommitted changes, or the command failed at this head. A failed result stays for its head, so it never reruns there.
export async function buildEvidence(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "e2e" | "now"> & { evidence?: EvidencePorts },
): Promise<EvidenceVerdict> {
  const command = evidenceCommand(root, slice.mission);
  const worktree = slice.state.worktree;
  if (!command || slice.state.phase !== "build" || !worktree || !existsSync(worktree)) return { proven: false };
  const facts = await worktreeFacts(worktree);
  if (!facts || facts.ahead < 1 || !facts.clean) return { proven: false };
  const folder = sliceDir(root, slice.mission, slice.id);
  const file = join(folder, EVIDENCE_RESULT);
  const stored = readResult(file);
  const mine = stored && stored.head === facts.head && stored.command === command ? stored : null;
  if (mine?.status === "done") return mine.ok ? { proven: true, facts } : { proven: false };
  const evidence = ports.evidence ?? defaultEvidencePorts;
  const now = (ports.now ?? Date.now)();
  if (mine?.status === "running") {
    const started = Date.parse(mine.started_at ?? "");
    const stale = !evidence.alive(mine.pid ?? 0) || !Number.isFinite(started) || now - started > EVIDENCE_TIMEOUT_MS + 60_000;
    if (!stale) return { proven: false, waiting: `checking the worktree at ${facts.head.slice(0, 7)} before replacing its seat` };
  }
  const stateFile = join(folder, "state.md");
  const fields = frontmatter(readText(stateFile));
  const runs = fields.evidence_head === facts.head ? Number(fields.evidence_runs) || 0 : 0;
  if (runs >= MAX_RUNS) return { proven: false };
  // The story specs share the preview site with a full browser suite run: wait for it rather than collide.
  const busy = e2eBusyFor(root, slice, ports.e2e);
  if (busy) return { proven: false, waiting: busy };
  writeFrontmatter(stateFile, { evidence_head: facts.head, evidence_runs: String(runs + 1) });
  rmSync(file, { force: true });
  const job: EvidenceJob = { command, cwd: worktree, head: facts.head, result: file, timeoutMs: EVIDENCE_TIMEOUT_MS };
  const pid = evidence.run(job, join(folder, "logs", "evidence.log"));
  if (!readResult(file)) writeResult(file, { head: facts.head, command, status: "running", pid, started_at: new Date(now).toISOString() });
  return { proven: false, waiting: `checking the worktree at ${facts.head.slice(0, 7)} before replacing its seat` };
}

// The proof line a proven worktree writes in place of the seat's own `build-done`.
export function evidenceProofLine(facts: WorktreeFacts, command: string): string {
  return `build-done (from evidence: ${facts.head.slice(0, 7)}, ${facts.ahead} commit${facts.ahead === 1 ? "" : "s"} ahead, clean tree, \`${command}\` passed; the seat stopped before writing it)`;
}
