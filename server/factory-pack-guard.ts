import { exec } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { factoryDir, sliceDir } from "./factory-layout";
import { sliceRepoRoot } from "./factory-manager";
import { frontmatter } from "./harness-layout";
import { DEFAULT_REA_EVIDENCE_REL } from "./quickpress-rea-pack-check";

// The pack guard check. A scout's builder writes a guard spec in the target repo that is meant to fail when the evidence is
// missing. The plugin proves it: the slice names the command in state.md (`pack_guard: <command>`), and before the pack review
// starts the command runs twice from the slice's repo root, once as is (must exit 0) and once with the evidence directories
// moved aside (must exit non-zero). A guard that stays green without its evidence tests nothing. The directories are renamed to
// `<dir>.pack-guard-aside`, put back in `finally`, and a leftover from a crash is put back before the next run; evidence is
// never deleted. No `pack_guard:` skips the check, unless the mission sets `pack_guard_required: on` (then it is a problem).

export const ASIDE_SUFFIX = ".pack-guard-aside";
export const GUARD_TIMEOUT_MS = 5 * 60_000;

export type GuardResult = { code: number; output: string; timedOut?: boolean };
// Runs the guard command in `cwd`. Injectable so tests never spawn a real test runner.
export type GuardRun = (command: string, cwd: string, timeoutMs: number) => Promise<GuardResult>;

export const runGuardCommand: GuardRun = (command, cwd, timeoutMs) =>
  new Promise((resolve) => {
    exec(command, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const failed = error as (Error & { code?: number | string; killed?: boolean }) | null;
      const output = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      if (!failed) return resolve({ code: 0, output });
      resolve({ code: typeof failed.code === "number" ? failed.code : 1, output: output || failed.message, timedOut: Boolean(failed.killed) });
    });
  });

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const tail = (text: string) => text.split(/\r?\n/).filter((line) => line.trim()).slice(-12).join("\n");

// The evidence directories the guard spec can read: the pack inside the worktree and the slice's own `evidence:` path.
export function guardEvidenceDirs(fields: Record<string, string>, worktree: string, ticket: string): string[] {
  const named = ticket && worktree ? join(worktree, DEFAULT_REA_EVIDENCE_REL, ticket) : "";
  return [...new Set([named, (fields.evidence || fields.evidence_dir || "").trim()].filter(Boolean))];
}

// Puts back any `<dir>.pack-guard-aside` a crashed run left. Returns problems (never deletes anything).
export function restoreLeftovers(dirs: string[]): string[] {
  const problems: string[] = [];
  for (const dir of dirs) {
    const aside = `${dir}${ASIDE_SUFFIX}`;
    if (!existsSync(aside)) continue;
    if (existsSync(dir)) {
      problems.push(`both ${dir} and ${aside} exist; the aside copy is left in place, merge it back by hand`);
      continue;
    }
    try {
      renameSync(aside, dir);
    } catch (error) {
      problems.push(`could not put ${aside} back as ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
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
  const dirs = guardEvidenceDirs(fields, worktree, ticket);
  // Crash recovery first, even when there is nothing to run.
  const problems = restoreLeftovers(dirs);
  if (!command || command === "off") {
    if ((mission.pack_guard_required ?? "").trim().toLowerCase() === "on" && command !== "off") {
      problems.push("name your pack guard command: write `pack_guard: <command>` in the slice's state.md (the test that must fail when the evidence is removed)");
    }
    return problems;
  }
  if (problems.length) return problems;
  const present = dirs.filter((dir) => existsSync(dir));
  // With no evidence there is nothing to move aside; the pack check reports the missing pack itself.
  if (!present.length) return [];
  const cwd = sliceRepoRoot(worktree, factoryDir(root));

  const withEvidence = await run(command, cwd, timeoutMs);
  if (withEvidence.timedOut) return [`pack guard did not finish in ${Math.round(timeoutMs / 60_000)} minutes with the evidence present (\`${command}\`)`];
  if (withEvidence.code !== 0) return [`pack guard fails with the evidence present (\`${command}\`, exit ${withEvidence.code}):\n${tail(withEvidence.output)}`];

  const moved: string[] = [];
  let without: GuardResult | null = null;
  try {
    for (const dir of present) {
      try {
        renameSync(dir, `${dir}${ASIDE_SUFFIX}`);
        moved.push(dir);
      } catch (error) {
        return [`pack guard could not move ${dir} aside to test it: ${error instanceof Error ? error.message : String(error)}`];
      }
    }
    without = await run(command, cwd, timeoutMs);
  } finally {
    for (const dir of moved) {
      try {
        renameSync(`${dir}${ASIDE_SUFFIX}`, dir);
      } catch (error) {
        problems.push(`could not put ${dir}${ASIDE_SUFFIX} back as ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (without?.timedOut) problems.push(`pack guard did not finish in ${Math.round(timeoutMs / 60_000)} minutes with the evidence removed (\`${command}\`)`);
  else if (without?.code === 0) problems.push(`pack guard still passes with the evidence removed, so it does not test the evidence (\`${command}\`)`);
  return problems;
}
