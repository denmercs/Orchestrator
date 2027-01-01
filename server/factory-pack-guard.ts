import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type Dirent, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { sliceRepoRoot } from "./factory-manager";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { type GuardJob, PACK_GUARD_RUNNER, RESULT_FILE } from "./pack-guard-program";
import { missionHooks } from "./mission-hooks";

// The pack guard check. A scout's builder writes a guard spec in the target repo that is meant to fail when the evidence is
// missing. The plugin proves it: the slice names the command in state.md (`pack_guard: <command>`), and a standalone script
// (server/pack-guard-program.ts, run as `node -e`) runs it twice from the slice's repo root, with the evidence directory in `PACK_EVIDENCE_DIR`:
// the real pack (must exit 0), then a fresh empty temp directory (must exit non-zero). The tick never waits on the runs: it
// spawns the script detached, answers "waiting", and reads the result the script writes to logs/pack-guard.json in the slice
// folder. A result belongs to one head, command and evidence listing (file names, sizes and mtimes); a new head or command, or
// changed evidence, runs again, and the same key reads the kept result again. A script that died or hung (its pid is
// gone, or it started more than twice the run timeout ago) is respawned, up to MAX_SPAWNS runs per head, then it is a problem.
// The evidence directory is the slice's `evidence:` path, else the mission's pack folder (its `packEvidenceRel` hook) under the
// ticket; with neither it is a problem. Nothing in the repo is renamed or deleted. No `pack_guard:` skips the check, unless the mission sets `pack_guard_required: on`
// (then it is a problem).

export const GUARD_TIMEOUT_MS = 5 * 60_000;
export const STALE_MARGIN_MS = 60_000;
export const MAX_SPAWNS = 3; // the first run plus two respawns per head

// Starts the script detached and returns its pid; `alive` says whether a pid still runs. Injectable so tests spawn nothing.
export type PackGuardPorts = {
  spawn(job: GuardJob, log: string): number;
  alive(pid: number): boolean;
  now?: () => number;
};


export const defaultPackGuardPorts: PackGuardPorts = {
  spawn(job, log) {
    mkdirSync(join(log, ".."), { recursive: true });
    const out = openSync(log, "a");
    try {
      const child = spawn(process.execPath, ["-e", PACK_GUARD_RUNNER, JSON.stringify(job)], {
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

// Atomic, like the program's own: the reader never sees a half-written file.
function writeResult(dir: string, result: Record<string, unknown>): void {
  const file = join(dir, RESULT_FILE);
  mkdirSync(join(dir, "logs"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

// A fingerprint of an evidence directory's listing: every file's path, size and mtime, recursively, hashed. A builder fix
// that rewrites the evidence without a new commit changes it. Not the file contents: the listing is cheap on every tick.
export function evidenceFingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (folder: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        try {
          const stat = statSync(path);
          lines.push(`${relative(dir, path).replace(/\\/g, "/")}\t${stat.size}\t${Math.floor(stat.mtimeMs)}`);
        } catch {
        }
      }
    }
  };
  walk(dir);
  return createHash("sha1").update(lines.sort().join("\n")).digest("hex").slice(0, 16);
}

type Stored = { head?: string; command?: string; evidence?: string; status?: string; started_at?: string | null; pid?: number; ok?: boolean | null; problems?: string[] };
function readResult(dir: string): Stored | null {
  try {
    return JSON.parse(readFileSync(join(dir, RESULT_FILE), "utf8")) as Stored;
  } catch {
    return null;
  }
}

// The evidence directories the slice has: its own `evidence:` path and the pack inside the worktree, under the folder
// the mission names (`rel`). The first that exists is the real pack.
export function guardEvidenceDirs(fields: Record<string, string>, worktree: string, ticket: string, rel?: string): string[] {
  const named = rel && ticket && worktree ? join(worktree, rel, ticket) : "";
  return [...new Set([(fields.evidence || fields.evidence_dir || "").trim(), named].filter(Boolean))];
}

export type PackGuardOutcome = { waiting: string } | { problems: string[] };

export async function packGuardGate(
  root: string,
  slice: FactorySlice,
  ticket: string,
  head: string,
  ports: PackGuardPorts = defaultPackGuardPorts,
  timeoutMs = GUARD_TIMEOUT_MS,
): Promise<PackGuardOutcome> {
  const folder = sliceDir(root, slice.mission, slice.id);
  const stateFile = join(folder, "state.md");
  const fields = frontmatter(readText(stateFile));
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md")));
  const command = (fields.pack_guard ?? "").trim();
  const worktree = slice.state.worktree;
  if (!command || command === "off") {
    if ((mission.pack_guard_required ?? "").trim().toLowerCase() === "on" && command !== "off") {
      return { problems: ["name your pack guard command: write `pack_guard: <command>` in the slice's state.md (the test that must fail when its evidence directory is empty)"] };
    }
    return { problems: [] };
  }
  const dirs = guardEvidenceDirs(fields, worktree, ticket, missionHooks(slice.mission)?.packEvidenceRel);
  if (!dirs.length) return { problems: ["no evidence path known for the pack guard: write `evidence: <dir>` in the slice's state.md"] };
  const real = dirs.find((dir) => existsSync(dir));
  // With no evidence there is nothing to compare; the pack check reports the missing pack itself.
  if (!real) return { problems: [] };

  const now = ports.now ?? Date.now;
  const result = readResult(folder);
  // A builder fix that changes the evidence but not the head must run again, not hit an old result: the evidence listing's
  // fingerprint is part of the key, so a result is kept and read again only while head, command and evidence all match.
  const evidence = evidenceFingerprint(real);
  // A run still going is waited on whatever the evidence; its result is checked against the evidence once it is done.
  const same = result && (result.head ?? "") === head && result.command === command ? result : null;
  const mine = same && (same.status !== "done" || same.evidence === undefined || same.evidence === evidence) ? same : null;
  if (mine?.status === "done") {
    // A result with no fingerprint (written before it was recorded) can't show the evidence is unchanged: used once, then dropped.
    if (mine.evidence === undefined) rmSync(join(folder, RESULT_FILE), { force: true });
    return { problems: mine.ok ? [] : mine.problems?.length ? mine.problems : ["pack guard failed (no detail in logs/pack-guard.json)"] };
  }
  if (mine?.status === "running") {
    const started = Date.parse(mine.started_at ?? "");
    const stale = !ports.alive(mine.pid ?? 0) || !Number.isFinite(started) || now() - started > 2 * timeoutMs + STALE_MARGIN_MS;
    if (!stale) return { waiting: "pack guard running" };
  }
  const key = `${head}:${createHash("sha1").update(command).digest("hex").slice(0, 10)}`;
  const spawns = fields.pack_guard_key === key ? Number(fields.pack_guard_spawns) || 0 : 0;
  if (spawns >= MAX_SPAWNS) {
    return { problems: [`pack guard did not finish (\`${command}\`): its run died or hung ${spawns} times on this head; check logs/pack-guard.log in the slice folder`] };
  }
  writeFrontmatter(stateFile, { pack_guard_key: key, pack_guard_spawns: String(spawns + 1) });
  rmSync(join(folder, RESULT_FILE), { force: true });
  const job: GuardJob = { command, cwd: sliceRepoRoot(worktree, factoryDir(root)), real, sliceDir: folder, head, timeoutMs, evidence };
  const pid = ports.spawn(job, join(folder, "logs", "pack-guard.log"));
  // The script writes its own running record at start; this one covers the gap and never overwrites the script's.
  if (!readResult(folder)) writeResult(folder, { head, command, evidence, started_at: new Date(now()).toISOString(), finished_at: null, pid, status: "running", ok: null, problems: [], tails: {} });
  return { waiting: "pack guard running" };
}
