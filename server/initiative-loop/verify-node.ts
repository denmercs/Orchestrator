import { writeFileSync } from "node:fs";
import { baseBranch, commitSubject } from "../../shared/story-method";
import type { TreePhase } from "../../shared/loop-tree";
import type { RepoVerify } from "../../shared/repo-pipeline";
import { proofInputOf } from "../plan-files";
import { guardCommands, guardHome } from "../guardrail-calls";
import { readHead } from "../head";
import { commitStory, unresolvedMerge } from "../story-git";
import { readStoryFiles, writeFrontmatter } from "../harness-layout";
import { ingestVerify, repoVerify, startStoryVerify, verifyFailureReport } from "../verify-gate";
import { readVerifyRuns } from "../verify-store";
import { PASS, STAY, type Initiative, type Outcome, type StoryFile, isCheckout, readText, stateFile } from "./common";
import type { LoopContext } from "./context";

const reread = (phaseDir: string, story: StoryFile) => readStoryFiles(phaseDir).find((item) => item.id === story.id) ?? story;

// How many failures block the story (the phase's `retries` overrides): the first sends Implement back, the last blocks.
export const VERIFY_RETRIES = 2;

// Puts the newest failure under `## Verify failures`: replaces the section, or adds it before `## Evidence` (else at the end).
export function writeVerifyFailures(file: string, text: string) {
  const state = readText(file);
  const section = `## Verify failures\n${text.trim()}\n\n`;
  const existing = /^##[ \t]+Verify failures[ \t]*\r?\n[\s\S]*?(?=^##\s|(?![\s\S]))/m;
  const evidence = /^##[ \t]+Evidence[ \t]*$/m;
  const next = existing.test(state)
    ? state.replace(existing, () => section)
    : evidence.test(state)
      ? state.replace(evidence, (heading) => section + heading)
      : `${state.trimEnd()}\n\n${section}`;
  writeFileSync(file, next, "utf8");
}

const verifyConfig = (init: Initiative, worktree: string | undefined) => {
  const config = repoVerify(init.root) ?? (worktree ? repoVerify(worktree) : null);
  return config?.commands.length ? config : null;
};

// Every command Verify will run: the lint, the verify commands, and the plan's run-it proof (when it has one).
function commandsToGuard(config: RepoVerify, worktree: string, story: StoryFile): string[] {
  const proof = proofInputOf(worktree, `origin/${baseBranch(story.meta.base)}`);
  return [...(config.lint ? [config.lint] : []), ...config.commands, ...(proof && proof !== "exempt" ? [proof.cmd] : [])];
}

// The story reaches the Verify node: no agent runs, so the node runs once in the same call. A repo with no verify block
// passes straight through without the step moving (it stays where it was until the PR opens, as before); a repo with one
// moves to the Verify step first. No agent runs there; the Review agent's id stays in `agent` until the PR opens.
export async function enterVerify(ctx: LoopContext, init: Initiative, phaseDir: string, story: StoryFile, phase: TreePhase): Promise<Outcome> {
  if (!verifyConfig(init, story.meta.worktree)) return runVerifyNode(ctx, init, phaseDir, story, phase);
  writeFrontmatter(story.path, { status: "reviewing", step: phase.id, cycle: null });
  return runVerifyNode(ctx, init, phaseDir, reread(phaseDir, story), phase);
}

// One look at the Verify node: skipped, still running, started, or finished. Every start and every tick comes here.
export async function runVerifyNode(ctx: LoopContext, init: Initiative, phaseDir: string, story: StoryFile, phase: TreePhase): Promise<Outcome> {
  const worktree = story.meta.worktree;
  if (!worktree) return STAY;
  const config = verifyConfig(init, worktree);
  if (!config) {
    writeFrontmatter(story.path, { verify: "skipped" });
    return PASS;
  }
  if (!isCheckout(worktree)) return { kind: "block", reason: "The story's worktree is not a checkout, so Verify cannot run.", cause: "verify" };
  const head = await readHead(worktree);
  if (!head) return { kind: "block", reason: "Could not read the story's HEAD to verify it.", cause: "verify" };
  let current = story;
  // A started job: take its result, or wait for it. This is also how a job survives a plugin reload.
  if (current.meta.verify === "running" && current.meta.verify_job) {
    await ingestVerify(ctx.verify, init, current, config, "node");
    current = reread(phaseDir, current);
    if (current.meta.status === "blocked") return STAY;
    if (current.meta.verify === "running") return STAY;
    // A result for the commit the story is at now: a pass moves on.
    if (current.meta.verify === "passed" && current.meta.verified_sha === head.sha) {
      writeFrontmatter(current.path, { verify_attempts: null });
      return PASS;
    }
    if (current.meta.verify === "failed") return failed(init, current, worktree, phase);
  } else if (current.meta.verify === "queued") {
    if (!(await guardCommands(guardHome(ctx), current, commandsToGuard(config, worktree, current)))) return STAY;
    await startStoryVerify(ctx.verify, init, current, config, current.meta.verify_sha ?? head.sha, "node");
    return STAY;
  }
  // Just entered, a Retry, or a result for an older commit: commit leftovers and verify what HEAD is now.
  const unresolved = await unresolvedMerge(worktree);
  if (unresolved) return { kind: "block", reason: `Unresolved merge: ${unresolved}`, cause: "verify" };
  await commitStory(worktree, commitSubject(readText(stateFile(worktree)), "Commit remaining changes"));
  const now = await readHead(worktree);
  if (!now) return { kind: "block", reason: "Could not read the story's HEAD to verify it.", cause: "verify" };
  if (!(await guardCommands(guardHome(ctx), current, commandsToGuard(config, worktree, current)))) return STAY;
  await startStoryVerify(ctx.verify, init, current, config, now.sha, "node");
  return STAY;
}

// A failed run: its report goes under `## Verify failures`; the story goes back to Implement, or blocks at the limit.
function failed(init: Initiative, story: StoryFile, worktree: string, phase: TreePhase): Outcome {
  const run = readVerifyRuns(init.dir, story.id).find((item) => !item.ok);
  const round = Number(story.meta.round) || 1;
  const attempts = (Number(story.meta.verify_attempts) || 0) + 1;
  const sha = (story.meta.verify_sha ?? run?.sha ?? "").slice(0, 7);
  writeVerifyFailures(stateFile(worktree), `Round ${round}, ${sha}:
${run ? verifyFailureReport(run) : "Verify failed"}`);
  writeFrontmatter(story.path, { verify_attempts: attempts });
  if (attempts >= (phase.retries ?? VERIFY_RETRIES)) return { kind: "block", reason: `Verify failed ${attempts} times; see ## Verify failures`, cause: "verify" };
  return { kind: "fail", round: round + 1 };
}
