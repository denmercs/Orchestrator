import { exec, execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FactorySlice } from "../../shared/factory";
import { factoryDir, sliceDir } from "./layout";
import { GuardrailRefusal, commandViolation, slicePolicyPath } from "../guardrail-calls";
import { frontmatter } from "../harness-layout";
import { QUICKPRESS_REA_MISSION } from "../mission-models";
import { atHead } from "../../shared/head-check";
import { prepareRuntime, readEvidence } from "../runtime-evidence";

// The build gate: code checks a finished build must pass before QA starts, so a seat's word ("I formatted", "I only
// skipped my own tests") is checked instead of trusted. A failing gate spends no round: the builder gets the list back and
// a new `build-done` re-runs it.
//
// - Format: `format_check:` in mission.md is a shell command run in the worktree; `{base}` is the merge base with the
//   slice's base branch. Exit 0 passes. `format_check: off` in a slice's state.md skips it.
// - Ship-proven skips: while a slice ships only its proven part (`ship_proven: on`), every test skip the slice adds must
//   carry `TODO(<follow_up>)`, and must not skip a test that already exists on the base branch (that hides a regression).

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const BASE_BRANCH = "origin/main";
const CHECK_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_LINES = 30;

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function mergeBase(worktree: string, branch = BASE_BRANCH): Promise<string> {
  return (await git(worktree, ["merge-base", "HEAD", branch])).trim();
}

export function formatCheckCommand(root: string, slice: FactorySlice): string {
  const own = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).format_check;
  if (own === "off") return "";
  if (own) return own;
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).format_check ?? "";
  return mission === "off" ? "" : mission;
}

export function buildGateCheckCommand(root: string, slice: FactorySlice): string {
  const own = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).build_gate_check;
  if (own === "off") return "";
  if (own) return own;
  const mission = frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).build_gate_check ?? "";
  return mission === "off" ? "" : mission;
}

export function evidenceGateEnabled(root: string, slice: FactorySlice): boolean {
  if (slice.state.kind !== "ship") return false;
  const own = (frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md"))).evidence_gate ?? "").trim().toLowerCase();
  const mission = (frontmatter(readText(join(factoryDir(root), "missions", slice.mission, "mission.md"))).evidence_gate ?? "").trim().toLowerCase();
  const setting = own || mission;
  if (setting === "off" || setting === "false" || setting === "0") return false;
  if (setting === "on" || setting === "true" || setting === "1") return true;
  if (slice.state.worktree && existsSync(slice.state.worktree) && readEvidence(slice.state.worktree).length > 0) return true;
  return slice.mission === QUICKPRESS_REA_MISSION;
}

// null when the command exits 0, else its last lines of output.
export async function runFormatCheck(worktree: string, command: string, base: string): Promise<string | null> {
  try {
    await execAsync(command.replaceAll("{base}", base), { cwd: worktree, timeout: CHECK_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return null;
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    if (failed.killed) return `did not finish in ${CHECK_TIMEOUT_MS / 60_000} minutes`;
    const output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`.trim() || failed.message || "failed";
    return output.split(/\r?\n/).filter((line) => line.trim()).slice(-OUTPUT_LINES).join("\n");
  }
}

const TEST_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const SKIP = /\b(?:test|it|describe)(?:\.describe)?\.(?:skip|fixme)\b|\bx(?:it|describe)\s*\(/;
const TITLE = /\(\s*(['"`])((?:(?!\1).)+)\1/;

export type AddedLine = { file: string; text: string };

// The lines a unified diff (`git diff -U0`) adds, with their file.
export function addedLines(diff: string): AddedLine[] {
  const lines: AddedLine[] = [];
  let file = "";
  for (const line of diff.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("+++ ")) file = line.startsWith("+++ b/") ? line.slice(6) : "";
    else if (line.startsWith("+") && file) lines.push({ file, text: line.slice(1) });
  }
  return lines;
}

// What is wrong with the skips a ship-proven round added. `baseText(file)` is the file on the base branch ("" when new).
export function skipProblems(added: AddedLine[], followUp: string, baseText: (file: string) => string): string[] {
  const tag = followUp ? `TODO(${followUp})` : "TODO(";
  const problems: string[] = [];
  for (const { file, text } of added) {
    if (!TEST_FILE.test(file) || !SKIP.test(text)) continue;
    if (!text.includes(tag)) problems.push(`${file}: a skip without \`${followUp ? tag : "TODO(<follow-up>)"}\` in its name or reason: ${text.trim().slice(0, 160)}`);
    const title = TITLE.exec(text.slice(text.search(SKIP)))?.[2];
    const before = title ? baseText(file) : "";
    if (title && before.includes(title)) problems.push(`${file}: skips "${title}", which already exists on the base branch; a failing existing test is a regression to report as blocked, not skip`);
  }
  return problems;
}

async function shipProvenSkipProblems(worktree: string, base: string, followUp: string): Promise<string[]> {
  const diff = await git(worktree, ["diff", "--unified=0", base, "HEAD", "--"]);
  const cache = new Map<string, string>();
  const onBase = (file: string) => cache.get(file) ?? "";
  const added = addedLines(diff);
  for (const file of new Set(added.filter((line) => TEST_FILE.test(line.file) && SKIP.test(line.text)).map((line) => line.file))) {
    cache.set(file, await git(worktree, ["show", `${base}:${file}`]).catch(() => ""));
  }
  return skipProblems(added, followUp, onBase);
}

// Accept pre-commit runtime evidence when `commitStory()` committed the working tree right before this gate:
// evidence is valid only if it passed on HEAD~1 and its file mtime is >= every non-.harness/ file in HEAD~1..HEAD.
async function preCommitEvidenceValid(worktree: string): Promise<boolean> {
  try {
    const parentSha = (await git(worktree, ["rev-parse", "HEAD~1"])).trim();
    const parentTree = (await git(worktree, ["rev-parse", "HEAD~1^{tree}"])).trim();
    if (!parentSha || !parentTree) return false;
    const files = readEvidence(worktree);
    const matching = files.filter(
      (f) => !f.invalid && f.ok === true && f.file && atHead(f, { sha: parentSha, tree: parentTree }, { tree: true }),
    );
    if (matching.length === 0) return false;
    const evidenceDir = join(worktree, ".harness", "evidence");
    const names = matching.flatMap((f) => (f.file ? [f.file] : []));
    const newestEvidence = Math.max(...names.map((name) => statSync(join(evidenceDir, name)).mtimeMs));
    const changed = (await git(worktree, ["diff", "--name-only", "HEAD~1", "HEAD"]))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith(".harness/"));
    for (const rel of changed) {
      const full = join(worktree, rel);
      if (existsSync(full) && statSync(full).mtimeMs > newestEvidence) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Every problem the finished build has; empty when it may go to QA. A gate that can't run (no git, no base) is reported,
// not skipped, so a broken setup can't pass it.
// With a `guardrails` port, a format or gate command the policy denies is never run: this throws GuardrailRefusal instead.
export async function buildGateProblems(root: string, slice: FactorySlice, guardrails?: { home: string }): Promise<string[]> {
  const worktree = slice.state.worktree;
  const fields = frontmatter(readText(join(sliceDir(root, slice.mission, slice.id), "state.md")));
  const command = formatCheckCommand(root, slice);
  const gateCommand = buildGateCheckCommand(root, slice);
  const shipProven = fields.ship_proven === "on";
  const evidenceGate = evidenceGateEnabled(root, slice);
  if (!command && !gateCommand && !shipProven && !evidenceGate) return [];
  if (guardrails) {
    const denied = await commandViolation(guardrails.home, slicePolicyPath(slice), [command, gateCommand].filter(Boolean));
    if (denied) throw new GuardrailRefusal(denied);
  }
  let base = "";
  try {
    base = await mergeBase(worktree);
  } catch (error) {
    if (command || gateCommand || shipProven) {
      return [`build gate: could not find the merge base with ${BASE_BRANCH}: ${error instanceof Error ? error.message : String(error)}`];
    }
    base = await git(worktree, ["rev-parse", "HEAD~1"]).then((out) => out.trim()).catch(() => "");
  }
  const problems: string[] = [];
  if (command) {
    const failed = await runFormatCheck(worktree, command, base);
    if (failed) problems.push(`format check failed (\`${command}\`). Fix it, commit, and write a new \`build-done\`:\n${failed}`);
  }
  if (gateCommand) {
    const failed = await runFormatCheck(worktree, gateCommand, base);
    if (failed) problems.push(`build gate check failed (\`${gateCommand}\`). Fix it, commit, and write a new \`build-done\`:\n${failed}`);
  }
  if (shipProven) problems.push(...(await shipProvenSkipProblems(worktree, base, fields.follow_up ?? "")));
  if (evidenceGate && base) {
    try {
      const runtime = await prepareRuntime(worktree, "review", { base });
      if (runtime.evidence?.status === "fail") {
        const isStale = (runtime.evidence.reason ?? "").includes("runtime evidence is stale");
        if (!isStale || !(await preCommitEvidenceValid(worktree))) {
          problems.push(
            `runtime evidence check failed (${runtime.evidence.reason ?? "not ok"}). Run \`node .harness/skills/run-the-app/scripts/run-the-app.mjs\` after your final edits/formatting, commit, and write a new \`build-done\`.`,
          );
        }
      }
    } catch {
    }
  }
  return problems;
}
