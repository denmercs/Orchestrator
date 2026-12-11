import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REPO_PIPELINE_FILE, parseRepoPipeline, uiGlobsOf, type RepoPipeline } from "../shared/repo-pipeline";
import { checkEvidence, isUiStory, type EvidenceFile, type EvidenceVerdict } from "../shared/runtime-evidence";
import { readCycles, type Cycle } from "../shared/story-method";
import { excludeHarness } from "./harness-layout";
import { readHead } from "./head";
import { kitDir } from "./kit-source";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

function repoOverride(worktree: string): RepoPipeline | null {
  const file = join(worktree, REPO_PIPELINE_FILE);
  return existsSync(file) ? parseRepoPipeline(readFileSync(file, "utf8")).override : null;
}

// The paths in the `**Files:**` list of `## Plan` in .harness/state.md: the first backticked path of each bullet.
function planFiles(worktree: string): string[] {
  const file = join(worktree, ".harness", "state.md");
  if (!existsSync(file)) return [];
  const plan = /^## Plan\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  const block = /^\*\*Files:\*\*\s*$([\s\S]*?)(?=^\*\*|(?![\s\S]))/m.exec(plan)?.[1] ?? "";
  return block.split(/\r?\n/).flatMap((line) => /^\s*[-*]\s+`([^`]+)`/.exec(line)?.[1] ?? []);
}

// What the story changes: `git diff --name-only <base>...HEAD`, uncommitted and untracked files, and the Plan's
// `**Files:**`, so round 1 (no diff yet) still knows what the story is about. Git failures count as no paths.
export function storyPaths(worktree: string, base: string): string[] {
  const tryGit = (args: string[]) => {
    try {
      return lines(git(worktree, args));
    } catch {
      return [];
    }
  };
  const diff = tryGit(["diff", "--name-only", `${base}...HEAD`]);
  const uncommitted = tryGit(["status", "--porcelain", "-uall"]).map((line) => line.slice(3).replace(/^"|"$/g, "").replace(/^.* -> /, ""));
  return [...new Set([...diff, ...uncommitted, ...planFiles(worktree)])];
}

// Whether run-the-app has a way to start the app, and when it has none, why.
export function canStartApp(worktree: string): { canStart: boolean; reason: string } {
  try {
    const scripts = (JSON.parse(readFileSync(join(worktree, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    if (["start", "dev", "preview"].some((name) => typeof scripts[name] === "string")) return { canStart: true, reason: "" };
  } catch {
    // no readable package.json: look at the other ways
  }
  if (readdirSync(worktree).some((name) => /^playwright\.config\./.test(name))) return { canStart: true, reason: "" };
  if (repoOverride(worktree)?.appUrl) return { canStart: true, reason: "" };
  return { canStart: false, reason: "no start/dev/preview script, no playwright.config.*, and no appUrl in .orchestrator/pipeline.json" };
}

// Every `.harness/evidence/run-*.json`, each with its file name; a file that is not valid JSON is marked invalid,
// and checkEvidence fails on it outright.
export function readEvidence(worktree: string): EvidenceFile[] {
  const dir = join(worktree, ".harness", "evidence");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^run-.*\.json$/.test(name))
    .sort()
    .map((name) => {
      try {
        return { ...(JSON.parse(readFileSync(join(dir, name), "utf8")) as EvidenceFile), file: name };
      } catch {
        return { file: name, invalid: true, reason: `${name} is not valid JSON` };
      }
    });
}

// prepareRuntime for a loop or pipeline step: a cycle agent runs the app only on the last unticked cycle (the parent
// and every non-cycle Implement or fix round always), so the cycles before it are not slowed by a run each.
export async function prepareStepRuntime(
  worktree: string,
  step: string,
  options: { base: string; state: string; cycle?: Cycle | null },
): Promise<Runtime> {
  const { cycle } = options;
  if (step === "implement" && cycle && readCycles(options.state).filter((item) => !item.done).at(-1)?.number !== cycle.number) return {};
  return prepareRuntime(worktree, step, { base: options.base });
}

// A failed prepareStepRuntime must not pass silently: Review gets a failing verdict naming the error, any other step none.
export function runtimeFailure(step: string, error: unknown): Runtime {
  const message = error instanceof Error ? error.message : String(error);
  console.warn("orchestrator: runtime evidence", message);
  return step === "review" ? { evidence: { status: "fail", reason: `runtime evidence could not be checked: ${message}` } } : {};
}

export type Runtime = { runApp?: boolean; evidence?: EvidenceVerdict };

// What a step's prompt needs about runtime evidence, for UI stories only (nothing for any other story).
// Implement: copies the kit's run-the-app skill into .harness/skills/run-the-app/ (kept out of git) and sets
// runApp. Review: the verdict on the evidence files against the committed head.
export async function prepareRuntime(worktree: string, step: string, options: { base: string }): Promise<Runtime> {
  if (step !== "implement" && step !== "review") return {};
  if (!isUiStory(storyPaths(worktree, options.base), uiGlobsOf(repoOverride(worktree)))) return {};
  if (step === "implement") {
    const dest = join(worktree, ".harness", "skills", "run-the-app");
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(join(kitDir(), "implement", "run-the-app"), dest, { recursive: true, filter: (source) => !source.endsWith(".test.mjs") && !source.endsWith(".live.mjs") });
    await excludeHarness(worktree);
    return { runApp: true };
  }
  const start = canStartApp(worktree);
  const head = await readHead(worktree);
  return {
    evidence: checkEvidence(readEvidence(worktree), {
      headSha: head?.sha ?? "",
      headTree: head?.tree ?? "",
      canStart: start.canStart,
      startReason: start.reason,
    }),
  };
}
