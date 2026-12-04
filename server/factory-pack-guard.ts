import { exec } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { sliceRepoRoot } from "./factory-manager";
import { frontmatter } from "./harness-layout";
import { DEFAULT_REA_EVIDENCE_REL } from "./quickpress-rea-pack-check";

// The pack guard check. A scout's builder writes a guard spec in the target repo that is meant to fail when the evidence is
// missing. The plugin proves it: the slice names the command in state.md (`pack_guard: <command>`), and before the pack review
// starts the command runs twice from the slice's repo root, with the evidence directory given in `PACK_EVIDENCE_DIR`:
//   1. PACK_EVIDENCE_DIR = the real pack: must exit 0.
//   2. PACK_EVIDENCE_DIR = a fresh empty temp directory: must exit non-zero.
// A guard that stays green on an empty evidence directory tests nothing (or ignores the variable). Nothing is renamed or
// deleted in the repo: the real evidence is never touched, and only the temp directory is removed afterwards.
// No `pack_guard:` skips the check, unless the mission sets `pack_guard_required: on` (then it is a problem).

export const EVIDENCE_ENV = "PACK_EVIDENCE_DIR";
export const GUARD_TIMEOUT_MS = 5 * 60_000;

export type GuardResult = { code: number; output: string; timedOut?: boolean };
// Runs the guard command in `cwd` with `env` added to the process environment. Injectable so tests never spawn a real test runner.
export type GuardRun = (command: string, cwd: string, timeoutMs: number, env: Record<string, string>) => Promise<GuardResult>;

export const runGuardCommand: GuardRun = (command, cwd, timeoutMs, env) =>
  new Promise((resolve) => {
    exec(command, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      const failed = error as (Error & { code?: number | string; killed?: boolean }) | null;
      const output = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      if (!failed) return resolve({ code: 0, output });
      resolve({ code: typeof failed.code === "number" ? failed.code : 1, output: output || failed.message, timedOut: Boolean(failed.killed) });
    });
  });

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const tail = (text: string) => text.split(/\r?\n/).filter((line) => line.trim()).slice(-12).join("\n");

// The evidence directories the slice has: the pack inside the worktree and the slice's own `evidence:` path. The first that exists is the real pack.
export function guardEvidenceDirs(fields: Record<string, string>, worktree: string, ticket: string): string[] {
  const named = ticket && worktree ? join(worktree, DEFAULT_REA_EVIDENCE_REL, ticket) : "";
  return [...new Set([(fields.evidence || fields.evidence_dir || "").trim(), named].filter(Boolean))];
}

export async function packGuardProblems(
  root: string,
  slice: FactorySlice,
  ticket: string,
  run: GuardRun = runGuardCommand,
  timeoutMs = GUARD_TIMEOUT_MS,
): Promise<string[]> {
  const fields = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md")));
  const command = (fields.pack_guard ?? "").trim();
  const worktree = slice.state.worktree;
  if (!command || command === "off") {
    if ((mission.pack_guard_required ?? "").trim().toLowerCase() === "on" && command !== "off") {
      return ["name your pack guard command: write `pack_guard: <command>` in the slice's state.md (the test that must fail when its evidence directory is empty)"];
    }
    return [];
  }
  const real = guardEvidenceDirs(fields, worktree, ticket).find((dir) => existsSync(dir));
  // With no evidence there is nothing to compare; the pack check reports the missing pack itself.
  if (!real) return [];
  const cwd = sliceRepoRoot(worktree, factoryDir(root));
  const minutes = Math.round(timeoutMs / 60_000);

  const withEvidence = await run(command, cwd, timeoutMs, { [EVIDENCE_ENV]: real });
  if (withEvidence.timedOut) return [`pack guard did not finish in ${minutes} minutes with the evidence present (\`${command}\`)`];
  if (withEvidence.code !== 0) return [`pack guard fails with the evidence present (\`${command}\`, exit ${withEvidence.code}):\n${tail(withEvidence.output)}`];

  const empty = mkdtempSync(join(tmpdir(), "pack-guard-empty-"));
  let without: GuardResult;
  try {
    without = await run(command, cwd, timeoutMs, { [EVIDENCE_ENV]: empty });
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  if (without.timedOut) return [`pack guard did not finish in ${minutes} minutes with an empty evidence directory (\`${command}\`)`];
  if (without.code === 0) {
    return [`pack guard still passes with the evidence removed, so it does not test the evidence (\`${command}\`); read the evidence directory from ${EVIDENCE_ENV} when it is set`];
  }
  return [];
}
