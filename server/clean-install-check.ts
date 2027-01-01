import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pipelineSettings } from "../shared/pipeline";
import { REPO_PIPELINE_FILE } from "../shared/repo-pipeline";
import { type StoryContext, stepPrompt } from "../shared/story-method";
import { recordTelemetry } from "./context-telemetry";
import { readFactory } from "./factory-layout";
import { factoryRepos } from "./factory-repos";
import { readMemory } from "./memory";
import { analyze } from "./repo-analyzer";
import { repoLint, repoPipelineConfig, repoPipelineError } from "./repo-pipeline";
import { stepPaths } from "./step-paths";
import { stepEndRow } from "./step-telemetry";
import { repoVerify } from "./verify-gate";

const run = promisify(execFile);

export type CleanInstallOptions = {
  // A pipeline file to use instead of the target's own committed one.
  pipeline?: string;
  // Leave the scratch folder in place after the run.
  keep?: boolean;
  // Where Orchestrator's own `server/` and `shared/` live; the checkout this file is in by default.
  sourceRoot?: string;
};

// One step of the walk: whether the plugin's own code for it worked on the clone, and why not.
export type CleanInstallStep = { name: string; ok: boolean; detail?: string };

// A line of Orchestrator's own code that will not hold for the repo; `file` is relative to the source root.
export type CleanInstallFinding = { file: string; line: number; why: string };

export type CleanInstallResult = {
  // The scratch clone; gone after the run unless `keep` was set.
  scratch: string;
  notes: string[];
  steps: CleanInstallStep[];
  findings: CleanInstallFinding[];
};

// Check how a repo fares on a clean install, without touching it: clone its committed state into a
// scratch folder under the OS temp dir, drop the loop's own folders, and write back only the pipeline file.
export async function cleanInstallCheck(target: string, options: CleanInstallOptions = {}): Promise<CleanInstallResult> {
  if (!existsSync(target)) throw new Error(`${target}: no such folder`);
  const scratch = await mkdtemp(join(tmpdir(), "clean-install-"));
  const result: CleanInstallResult = { scratch, notes: [], steps: [], findings: [] };
  try {
    await run("git", ["clone", "-q", "--local", resolve(target), scratch]);
    const committed = join(scratch, REPO_PIPELINE_FILE);
    let pipeline = "{}\n";
    if (options.pipeline) pipeline = await readFile(options.pipeline, "utf8");
    else if (existsSync(committed)) pipeline = await readFile(committed, "utf8");
    else result.notes.push("no pipeline file in the target; using {}");
    await rm(join(scratch, ".harness"), { recursive: true, force: true });
    await rm(join(scratch, ".orchestrator"), { recursive: true, force: true });
    await mkdir(dirname(committed), { recursive: true });
    await writeFile(committed, pipeline);
    result.steps = await walk(scratch);
    const sourceRoot = options.sourceRoot ?? DEFAULT_SOURCE_ROOT;
    const keys = [...ASSUMED.filter(({ needs }) => !existsSync(join(scratch, needs))), ...(await nameKeys(target, sourceRoot))];
    result.findings = await scan(sourceRoot, keys);
    return result;
  } finally {
    if (!options.keep) await rm(scratch, { recursive: true, force: true });
  }
}

// The story's steps, each through the plugin's real functions on the clone, with no model and no host.
async function walk(clone: string): Promise<CleanInstallStep[]> {
  const steps: [string, () => string | null | Promise<string | null>][] = [
    ["pipeline read", () => pipelineRead(clone)],
    ["plan prompt", () => planPrompt(clone)],
    ["verify", () => verifyCommands(clone)],
    ["lint", () => lintCommand(clone)],
    ["memory", () => memorySeed(clone)],
    ["telemetry", () => telemetry(clone)],
    ["factory read", () => factoryRead(clone)],
  ];
  const out: CleanInstallStep[] = [];
  // A throw is that step failing, not the check.
  for (const [name, check] of steps) {
    try {
      const detail = await check();
      out.push(detail === null ? { name, ok: true } : { name, ok: false, detail });
    } catch (e) {
      out.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

function pipelineRead(clone: string) {
  const error = repoPipelineError(clone);
  if (error) return error.error;
  repoPipelineConfig(pipelineSettings.schema.parse({}), clone);
  return null;
}

// What Orchestrator may assume a repo has: what a step prompt names for it, the file or folder the clone needs, and
// how a code line shows the assumption. The clone lacking one fails the plan prompt step when the prompt names it, and
// keys the scan either way: the loop's vocabulary reads `CONTEXT.md` and `docs/context/` even when the prompt does
// not name them. `.harness/bin/brief` is left out: the plugin writes it into the worktree.
type ScanKey = { pattern: RegExp; why: string; guardable?: true };
const ASSUMED: (ScanKey & { named: string; needs: string })[] = [
  { named: "npm test", needs: "package.json", pattern: /npm test|package\.json/, why: "assumes package.json (npm test); the repo has none" },
  { named: "CONTEXT.md", needs: "CONTEXT.md", pattern: /CONTEXT\.md/, why: "assumes CONTEXT.md; the repo has none", guardable: true },
  { named: "docs/context/", needs: "docs/context", pattern: /docs\/context/, why: "assumes docs/context; the repo has none", guardable: true },
];

const MADE_UP_STORY: StoryContext = {
  id: "CI-S1",
  title: "Clean-install check",
  body: "A made-up story for the clean-install check.",
  ticketKey: null,
  ticketUrl: null,
  storyFile: null,
  storiesDir: null,
  phaseLabel: null,
  phaseTitle: null,
  architectureFile: null,
  initiativeTitle: null,
  initiativeFile: null,
  branch: "clean-install-check",
  base: "origin/main",
};

function planPrompt(clone: string) {
  const prompt = stepPrompt("plan", MADE_UP_STORY, { round: 1 });
  const lacking = ASSUMED.filter(({ named, needs }) => prompt.includes(named) && !existsSync(join(clone, needs)));
  return lacking.length ? lacking.map(({ named, needs }) => `the prompt names ${named} but the repo has no ${needs}`).join("; ") : null;
}

// The plugin writes this into the worktree, so the clone lacking it is not a finding.
const BRIEF = ".harness/bin/brief";

// A command's first word is an absolute file, a file in the clone, a program on PATH, or the plugin's `brief`. The
// command is not run.
function resolves(clone: string, command: string) {
  const word = command.trim().split(/\s+/)[0] ?? "";
  if (word === BRIEF) return true;
  if (isAbsolute(word)) return existsSync(word);
  if (word.includes("/")) return existsSync(join(clone, word));
  return (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, word)));
}

const unresolved = (clone: string, commands: string[]) => {
  const bad = commands.filter((c) => !resolves(clone, c));
  return bad.length ? `not found: ${bad.join(", ")}` : null;
};

function verifyCommands(clone: string) {
  const commands = repoVerify(clone)?.commands ?? [];
  return commands.length ? unresolved(clone, commands) : "no verify commands";
}

function lintCommand(clone: string) {
  const lint = repoLint(clone);
  return lint ? unresolved(clone, [lint]) : "no lint command";
}

// A tracked file a plan could name, so Implement's path list has something real in it.
const PLANNABLE = /\.(?:[cm]?[jt]sx?|json|md|css|ya?ml|sh|toml)$/;

async function memorySeed(clone: string) {
  // No cost cap and no corrections pass: the facts seed only, so no model is asked.
  await analyze(clone, { costCap: 0, corrections: false });
  if (readMemory(clone).areas.length === 0) return "the memory seed wrote no areas";
  const { stdout } = await run("git", ["ls-files"], { cwd: clone });
  const file = stdout.split("\n").find((f) => PLANNABLE.test(f));
  if (!file) return "no tracked file a plan could name";
  const paths = stepPaths("implement", { plan: `**Files:**\n- \`${file}\``, diff: [] });
  return paths.includes(file) ? null : `Implement's paths leave out ${file}`;
}

async function telemetry(clone: string) {
  const slug = "clean-install-check";
  const story = { path: join(clone, ".harness", "initiatives", slug, "stories", "CI-S1.md"), id: "CI-S1", meta: { step: "implement", step_started_at: new Date(0).toISOString() } };
  const row = stepEndRow(story, "done", [], new Date());
  if (!row) return "no telemetry row for a started step";
  if (row.initiative !== slug) return `the row's initiative is ${row.initiative}, not ${slug}`;
  // A scratch file, never the host's telemetry log.
  const file = join(clone, ".harness", "clean-install-telemetry.jsonl");
  await recordTelemetry(row, file);
  const rows = (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
  return rows === 1 ? null : `the telemetry file has ${rows} rows, not 1`;
}

function factoryRead(clone: string) {
  readFactory(clone);
  factoryRepos(clone);
  return null;
}

const DEFAULT_SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));

// A repo's name: its origin's repo name, or its folder when it has no origin.
async function repoName(dir: string) {
  const origin = await run("git", ["remote", "get-url", "origin"], { cwd: dir }).catch(() => null);
  return origin ? basename(origin.stdout.trim()).replace(/\.git$/, "") : basename(resolve(dir));
}

// The repo's own names, read at run time: its folder and its origin's repo name. A line naming one special-cases the
// repo. Names under four characters are skipped: they would match ordinary words. None when the target is the source
// repo itself: its own name is everywhere in its code.
async function nameKeys(target: string, sourceRoot: string): Promise<ScanKey[]> {
  const name = await repoName(target);
  if (name.toLowerCase() === (await repoName(sourceRoot)).toLowerCase()) return [];
  const names = new Set([basename(resolve(target)), name]);
  return [...names]
    .filter((name) => name.length >= 4)
    .map((name) => ({ pattern: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"), why: `names the repo ${name}` }));
}

// A comment line (starting `//`, `/*` or `*`) is not an assumption.
const COMMENT = /^\s*(?:\/\/|\/\*|\*)/;

// A code line that tests for the path it names.
const GUARD = /existsSync\(/;

// Orchestrator's own non-test TypeScript in `server/` and `shared/`, one finding per key per matching code line. A key
// marked `guardable` gives no finding in a file that tests for its path with `existsSync(`: that file checks before it names. This
// file is left out: its keys name every assumption.
async function scan(root: string, keys: ScanKey[]): Promise<CleanInstallFinding[]> {
  if (keys.length === 0) return [];
  const self = "server/clean-install-check.ts";
  const files: string[] = [];
  for (const top of ["server", "shared"]) {
    if (!existsSync(join(root, top))) continue;
    for (const f of await readdir(join(root, top), { recursive: true })) {
      const file = `${top}/${f.split("\\").join("/")}`;
      if (file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== self) files.push(file);
    }
  }
  const findings: CleanInstallFinding[] = [];
  for (const file of files.sort()) {
    const lines = (await readFile(join(root, file), "utf8")).split("\n");
    const code = lines.filter((text) => !COMMENT.test(text));
    const unguarded = keys.filter(({ pattern, guardable }) => !(guardable && code.some((text) => GUARD.test(text) && pattern.test(text))));
    lines.forEach((text, i) => {
      if (COMMENT.test(text)) return;
      for (const { pattern, why } of unguarded) if (pattern.test(text)) findings.push({ file, line: i + 1, why });
    });
  }
  return findings;
}

export const CLEAN_INSTALL_USAGE = "usage: node scripts/clean-install-check.mjs <target> [--pipeline <file>] [--keep]";

export function parseCleanInstallArgs(argv: string[]): { target: string; pipeline?: string; keep: boolean } {
  let target: string | undefined;
  let pipeline: string | undefined;
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--keep") keep = true;
    else if (arg === "--pipeline") {
      pipeline = argv[++i];
      if (!pipeline) throw new Error("--pipeline needs a file");
    } else if (arg.startsWith("-")) throw new Error(`Unknown flag ${arg}`);
    else if (target) throw new Error(`Give one target, got ${target} and ${arg}`);
    else target = arg;
  }
  if (!target) throw new Error("Give the target repo to check");
  return { target, pipeline, keep };
}

// The report: any notes, one line per step, then the needed changes as `file:line — why`.
export function formatCleanInstall(result: CleanInstallResult, keep: boolean): string {
  const lines = [...result.notes, "Steps:"];
  for (const step of result.steps) lines.push(step.ok ? `  ok   ${step.name}` : `  fail ${step.name} — ${step.detail ?? "failed"}`);
  if (result.findings.length === 0) lines.push("Needed changes: none");
  else {
    lines.push(`Needed changes (${result.findings.length}):`);
    for (const f of result.findings) lines.push(`  ${f.file}:${f.line} — ${f.why}`);
  }
  if (keep) lines.push(`Scratch clone kept at ${result.scratch}`);
  return lines.join("\n");
}
