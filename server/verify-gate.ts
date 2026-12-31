// Verify at the merge gate: what a repo asks for, what a story's frontmatter records, and the port to the runner.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { globMatch } from "../shared/runtime-evidence";
import { baseBranch as conflictBase } from "../shared/story-method";
import { shapeChecks, storyShape } from "../shared/story-shape";
import { REPO_PIPELINE_FILE, parseRepoPipeline, verifyOf, type RepoSecondReview, type RepoVerify } from "../shared/repo-pipeline";
import type { VerifyCommand, VerifyGate, VerifyJob, VerifyResult, VerifyRun, VerifyState } from "../shared/verify";
import { recordTelemetry, type TelemetryRow } from "./context-telemetry";
import { writeFrontmatter } from "./harness-layout";
import { recordDecision } from "./decision-log";
import { block, isCheckout, type Initiative, type StoryFile } from "./initiative-loop/common";
import { kitDir } from "./kit-source";
import { proofInputOf, scopeInputOf } from "./plan-files";
import { appendVerifyRun, readVerifyRuns } from "./verify-store";
import { postVerifyStatus } from "./verify-status";
import { finishVerify, readVerify, snapshotFromJob, startVerify } from "./verify-run";

// The repo's `"verify"` block from `.orchestrator/pipeline.json` with defaults filled in, or null when it sets none
// (or the file is missing or broken), so only a repo that opts in is gated.
export function repoVerify(cwd: string | null): RepoVerify | null {
  if (!cwd) return null;
  const file = join(cwd, REPO_PIPELINE_FILE);
  if (!existsSync(file)) return null;
  return verifyOf(parseRepoPipeline(readFileSync(file, "utf8")).override);
}

const STATUSES = ["queued", "running", "passed", "failed"] as const;

// The merge gate for a story from its frontmatter (`verify`, `verify_sha`, `verified_sha`). Not configured when the
// repo has no verify block or no commands. The second Review applies only when the story has `second_review_sha` and the
// repo has a `secondReview` block; its stale list counts only if it was compared at `headSha` (else null: not compared).
export function gateOf(meta: Record<string, string | undefined>, config: RepoVerify | null, secondReview: RepoSecondReview | null = null, headSha: string | null = null): VerifyGate {
  const status = STATUSES.find((value) => value === meta.verify) ?? null;
  return {
    configured: Boolean(config && config.commands.length > 0),
    status,
    verifySha: meta.verify_sha || null,
    verifiedSha: meta.verified_sha || null,
    secondReview: secondReview && meta.second_review_sha ? { stale: headSha && meta.second_review_stale_sha === headSha ? staleList(meta.second_review_stale) : null } : null,
  };
}

const staleList = (value: string | undefined) => (value ?? "").split(",").map((file) => file.trim()).filter(Boolean);

// The runner as the loop sees it, so tests never spawn one.
export type VerifyDriver = {
  start: (job: VerifyJob) => Promise<{ jobId: string } | { queued: true }>;
  read: (jobId: string) => VerifyState;
  finish: (jobId: string) => Promise<void>;
  snapshot: (jobId: string, opts: { initiativeDir: string; storyId: string; base: string | null }) => Promise<string | null>;
  // Writes a telemetry row; optional so a test driver can leave it out.
  record?: (row: TelemetryRow) => Promise<void>;
};

export const realVerifyDriver: VerifyDriver = {
  start: (job) => startVerify(job),
  read: (jobId) => readVerify(jobId),
  finish: (jobId) => finishVerify(jobId),
  snapshot: (jobId, opts) => snapshotFromJob(jobId, opts),
  record: (row) => recordTelemetry(row),
};

const shortSha = (sha: string) => sha.slice(0, 7);

// The proof as Verify runs it: a `{kit}` token in the command is the quoted kit folder (a clean checkout has no skills),
// and a perf story's Expect is forced to `verdict=faster`, so only a bench run that got faster can pass.
function resolvedProof(proof: NonNullable<VerifyJob["proof"]> | null, perf: boolean): NonNullable<VerifyJob["proof"]> | null {
  if (proof === null || proof === "exempt") return proof;
  const cmd = proof.cmd.includes("{kit}") ? proof.cmd.replaceAll("{kit}", JSON.stringify(kitDir())) : proof.cmd;
  return { cmd, expect: perf ? "verdict=faster" : proof.expect };
}

export const COULDNT_RUN = "Verify couldn't run: ";

// Why a result is an infrastructure problem and not a verdict: no command ran and the scope check did not fail
// (no checkout, missing commit, couldn't list the changes). Null for a real pass or failure.
export function couldNotRun(result: VerifyResult): string | null {
  if (result.ok || result.commands.length > 0) return null;
  if (typeof result.scope === "object" && result.scope.outOfScope.length > 0) return null;
  return result.reason ?? "no reason recorded";
}

// Starts Verify on `sha` and records it: `running` with the job, or `queued` (no job) when another run holds the repo, so
// the next tick asks again.
export async function startStoryVerify(driver: VerifyDriver, init: Initiative, story: StoryFile, config: RepoVerify, sha: string, trigger = "new-head"): Promise<void> {
  const { meta } = story;
  const worktree = isCheckout(meta.worktree) ? meta.worktree : null;
  const checks = shapeChecks(storyShape(meta));
  const job: VerifyJob = {
    repo: worktree ?? init.root,
    repoKey: init.root,
    sha,
    branch: meta.branch,
    base: `origin/${conflictBase(meta.base)}`,
    config,
    storyId: story.id,
    trigger,
    ...(worktree ? { plan: scopeInputOf(worktree), proof: resolvedProof(proofInputOf(worktree, `origin/${conflictBase(meta.base)}`), storyShape(meta) === "perf") } : {}),
    ...(checks.length > 0 ? { checks } : {}),
  };
  // A job still recorded here was started for an older head (or is lost): clean it up, as its result is no longer wanted.
  if (meta.verify_job) await driver.finish(meta.verify_job);
  const started = await driver.start(job);
  // The lost-retry count belongs to a head: it is kept when the same head restarts, and cleared on a new head.
  // The frontmatter trigger always matches the started job, so a new head never inherits an older head's scope-explained.
  const carried = trigger === "new-head" ? null : trigger;
  const lost: Record<string, null> = meta.verify_sha === sha ? {} : { verify_lost: null };
  if ("jobId" in started) {
    writeFrontmatter(story.path, { verify: "running", verify_sha: sha, verify_job: started.jobId, verify_trigger: carried, ...lost });
    recordDecision(story, { kind: "verify", text: `Verify started on ${shortSha(sha)}`, by: "plugin", why: "the verify job was started on the PR head" });
    if (config.githubStatus && meta.pr) await postVerifyStatus(story, job.repo, sha, { state: "pending", description: `Verify running on ${shortSha(sha)}` });
  } else {
    writeFrontmatter(story.path, { verify: "queued", verify_sha: sha, verify_job: null, verify_trigger: carried, ...lost });
  }
}

// One tick of a started job. A finished run is recorded and its result written; a lost runner is retried once, then blocks.
export async function ingestVerify(driver: VerifyDriver, init: Initiative, story: StoryFile, config: RepoVerify, trigger = "new-head"): Promise<void> {
  const { meta } = story;
  const jobId = meta.verify_job;
  if (!jobId) return;
  const state = driver.read(jobId);
  if (state.state === "running") return;
  if (state.state === "lost") {
    if (Number(meta.verify_lost) >= 1) {
      writeFrontmatter(story.path, { verify: null, verify_job: null, verify_lost: null });
      block(story, `${COULDNT_RUN}the runner exited without a result twice`, "verify", "step");
      return;
    }
    await startStoryVerify(driver, init, story, config, meta.verify_sha ?? "", trigger);
    writeFrontmatter(story.path, { verify_lost: 1 });
    return;
  }
  const { result } = state;
  const at = new Date().toISOString();
  const base = `origin/${conflictBase(meta.base)}`;
  // The coverage snapshot is taken from the job's checkout before `finish` removes it; a failure here never fails the run.
  let coverage: string | null = null;
  if (result.ok) {
    try {
      coverage = await driver.snapshot(jobId, { initiativeDir: init.dir, storyId: story.id, base });
    } catch (error) {
      console.warn(`Coverage snapshot for ${story.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  appendVerifyRun(init.dir, story.id, { ...result, storyId: story.id, trigger, base, at, coverage });
  // The trigger was for this run only; the next one starts from "new-head" again.
  if (meta.verify_trigger) writeFrontmatter(story.path, { verify_trigger: null });
  // A run that could not run is not a verdict: block the step (Run Verify again) so Fix CI does not chase it.
  const unrun = couldNotRun(result);
  if (unrun !== null) {
    writeFrontmatter(story.path, { verify: null, verify_job: null, verify_lost: null });
    block(story, COULDNT_RUN + unrun, "verify", "step");
    await driver.finish(jobId);
    return;
  }
  writeFrontmatter(
    story.path,
    result.ok
      ? { verify: "passed", verified_sha: meta.verify_sha ?? result.sha, verified_at: at, verify_job: null, verify_lost: null }
      : { verify: "failed", verify_job: null, verify_lost: null },
  );
  const short = shortSha(result.sha);
  const failedCommand = result.commands.find((command) => command.exit !== 0);
  const failedWhy = failedCommand ? `\`${failedCommand.cmd}\` failed at ${short}` : `${result.reason ?? "it did not pass"} at ${short}`;
  recordDecision(story, { kind: "verify", text: `Verify ${result.ok ? "passed" : "failed"} on ${short}`, by: "plugin", why: result.ok ? `every command passed at ${short}` : failedWhy });
  recordScope(story, result);
  await recordLint(driver, init, story, result, at);
  await driver.finish(jobId);
}

// One `verify.lint` row per run whose lint row failed, for counting saved Review rounds later. A failed write is caught: the log is a record, not a gate.
async function recordLint(driver: VerifyDriver, init: Initiative, story: StoryFile, result: VerifyResult, at: string) {
  const lint = result.commands.find((command) => command.kind === "lint" && command.exit !== 0);
  if (!lint || !driver.record) return;
  try {
    await driver.record({ at, agentId: "", provider: "", step: "verify", used: null, max: null, event: "verify.lint", story: story.id, initiative: init.slug, lintFiles: lint.lintFiles });
  } catch {
    // Dropped on purpose.
  }
}

// Files outside the plan are a decision of their own: what was found, and whether the story explained it. Nothing is written when no scope check found anything.
function recordScope(story: StoryFile, result: VerifyResult) {
  const scope = result.scope;
  if (typeof scope !== "object") return;
  const files = [...scope.outOfScope, ...scope.explained];
  if (files.length === 0) return;
  const out = scope.outOfScope.length;
  const noun = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const text = out > 0 ? `Verify found ${noun(out)} outside the plan at ${shortSha(result.sha)}` : `Verify found ${noun(scope.explained.length)} outside the plan at ${shortSha(result.sha)}, all explained`;
  const why = out > 0 ? `${scope.outOfScope.join(", ")}: not explained under Scope changes${scope.explained.length ? `; explained: ${scope.explained.join(", ")}` : ""}` : `${scope.explained.join(", ")}: explained under Scope changes`;
  recordDecision(story, { kind: "scope", text, by: "plugin", why });
}

// Run Verify again: forgets the recorded verdict and job so the next tick starts a fresh run at the current head. A story
// that Verify itself blocked (failed at the Fix CI cap, or couldn't run) goes back to pr-open; fix_attempts is kept, so a
// second failure gives up again. Refuses while a run is queued or running, a repo with no verify block, and any other block.
export function rerunVerify(story: StoryFile, config: RepoVerify | null): { error: string | null } {
  const { meta } = story;
  if (!config || config.commands.length === 0) return { error: "This repo has no Verify commands." };
  if (meta.verify === "queued" || meta.verify === "running") return { error: `Verify is already running on ${shortSha(meta.verify_sha ?? "")}` };
  const blocked = meta.status === "blocked";
  if (blocked && !((meta.blocked_reason ?? "").startsWith(COULDNT_RUN) || (meta.verify === "failed" && meta.block_kind === "ci"))) {
    return { error: `${story.id} is blocked for another reason; retry or fix that first.` };
  }
  if (!blocked && meta.status !== "pr-open") return { error: `${story.id} has no open PR.` };
  const unblock: Record<string, string | null> = blocked ? { status: "pr-open", blocked_reason: null, blocked_from: null, blocked_at: null, block_kind: null, block_cause: null } : {};
  writeFrontmatter(story.path, { verify: null, verify_job: null, verify_lost: null, ...unblock });
  recordDecision(story, { kind: "verify", text: "Verify cleared: it runs again on the next check", by: "plugin", why: "the earlier verify result was dropped" });
  return { error: null };
}

// Fix CI finished without committing: if the head's newest run failed only on scope, and no explained re-run has been
// tried at this head, queue Verify again at it (watchPr starts it). Unlike rerunVerify it keeps the story's failed
// verdict until then and never goes through GitHub CI. Returns whether it queued.
export function requeueVerifyForScope(story: StoryFile, init: Initiative, config: RepoVerify | null): boolean {
  const { meta } = story;
  if (!config || config.commands.length === 0) return false;
  if (meta.verify !== "failed" || !meta.verify_sha || meta.verify_sha !== meta.fixed_sha) return false;
  const runs = readVerifyRuns(init.dir, story.id).filter((run) => run.sha === meta.verify_sha);
  const newest = runs[0];
  if (!newest || newest.commands.some((command) => command.exit !== 0)) return false;
  if (typeof newest.scope !== "object" || newest.scope.outOfScope.length === 0) return false;
  if (runs.some((run) => run.trigger === "scope-explained")) return false;
  writeFrontmatter(story.path, { verify: "queued", verify_sha: meta.verify_sha, verify_job: null, verify_trigger: "scope-explained" });
  recordDecision(story, { kind: "verify", text: `Verify queued again on ${shortSha(meta.verify_sha)}: Fix CI explained the scope`, by: "plugin", why: "Fix CI explained the scope, so Verify reruns" });
  return true;
}

// The same text is written in the string program in server/verify-program.ts, which cannot import it: change both together.
const NO_PROOF = "no ## Proof in the plan";

// The Fix CI text for a failed proof row: a plan with no proof says how to add one, any other names the proof and its tail.
function proofFailure(command: VerifyCommand): string {
  if (command.tail === NO_PROOF) {
    return `${NO_PROOF}. To fix: add a \`## Proof\` section to .harness/state.md with \`**Run:** \\\`<command>\\\`\` and \`**Expect:** <text the output must contain>\`, or \`**Exempt:** ui\` / \`**Exempt:** docs\` for a UI or docs-only story.`;
  }
  const how = command.exit === null ? "timed out" : `exit ${command.exit}`;
  return `The run-it proof \`${command.cmd}\` failed (${how}):\n${command.tail}`;
}

// The Fix CI text for a failed run: every failing command with its exit and tail (the lint row says it ran on the changed
// files), a scope failure with its files and the way out, or else the run's reason.
export function verifyFailureReport(run: VerifyRun): string {
  const failed = run.commands.filter((command) => command.exit !== 0);
  if (failed.length > 0) {
    return failed
      .map((command) => {
        const how = command.exit === null ? "timed out" : `exit ${command.exit}`;
        if (command.kind === "proof") return proofFailure(command);
        const where = command.kind === "lint" ? " on the changed files" : "";
        return `\`${command.cmd}\` failed${where} (${how}):\n${command.tail}`;
      })
      .join("\n\n");
  }
  if (typeof run.scope === "object" && run.scope.outOfScope.length > 0) {
    const unreadable = run.scope.unreadable ?? [];
    const unplanned = run.scope.outOfScope.filter((file) => !unreadable.includes(file));
    const lines: string[] = [];
    if (unplanned.length > 0) {
      lines.push(`These files are outside the story's plan:\n${unplanned.map((file) => `- ${file}`).join("\n")}\nTo fix: revert these, or add them under \`## Scope changes\` with a reason.`);
    }
    for (const file of unreadable) lines.push(`The note for ${file} under \`## Scope changes\` couldn't be read. To fix: write it as \`path\`: reason.`);
    return lines.join("\n");
  }
  return run.reason ?? "Verify failed";
}

// The Fix CI text for a head that failed Verify: its recorded run (never GitHub logs), then GitHub's own failing
// checks if any. With no failed run on record for this head, it still says Verify failed there.
export function verifyFixReport(init: Initiative, story: StoryFile, headSha: string, githubReport: string): string {
  const run = readVerifyRuns(init.dir, story.id).find((item) => item.sha === headSha && !item.ok);
  const verify = `### Verify (${shortSha(headSha)})
${run ? verifyFailureReport(run) : `Verify failed on ${shortSha(headSha)}; its run is not on record.`}`;
  return githubReport ? `${verify}

${githubReport}` : verify;
}

const gitOut = (repo: string, args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

const mergeBaseOf = (repo: string, base: string, sha: string) => gitOut(repo, ["merge-base", `origin/${base}`, sha]).trim();

// The story's own patch for one file at `sha`: its `-U0` diff against the merge-base with `origin/<base>`, reduced to
// the `+`/`-` lines so a merge from the base that only shifts the story's lines leaves it the same.
function storyPatch(repo: string, base: string, sha: string, file: string): string {
  return gitOut(repo, ["diff", "-U0", mergeBaseOf(repo, base, sha), sha, "--", file])
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"))
    .join("\n");
}

// The high-risk files (matching `paths`) whose story patch differs between the second Review's sha and the head,
// sorted. A file counts if it changed at either sha, so one the story stopped changing is listed. Throws when git can't
// compare (missing commit, no `origin/<base>`); the caller decides what that means.
export function highRiskChanged(input: { repo: string; base: string; reviewedSha: string; headSha: string; paths: string[] }): string[] {
  const { repo, base, reviewedSha, headSha, paths } = input;
  const changedAt = (sha: string) =>
    gitOut(repo, ["diff", "--name-only", mergeBaseOf(repo, base, sha), sha])
      .split("\n")
      .map((file) => file.trim())
      .filter(Boolean);
  return [...new Set([...changedAt(reviewedSha), ...changedAt(headSha)])]
    .filter((file) => paths.some((glob) => globMatch(glob, file)))
    .filter((file) => storyPatch(repo, base, reviewedSha, file) !== storyPatch(repo, base, headSha, file))
    .sort();
}

// Compares the story's high-risk files at the second Review's sha with the PR head, once per head: writes
// `second_review_stale` (the changed files, comma-joined, empty when none) and `second_review_stale_sha`. Applies only
// when the story has `second_review_sha` and the repo has a `secondReview` block. When git can't compare, nothing is
// written, so the head stays uncompared (the merge holds) and the next tick tries again; the error is logged.
export function secondReviewStaleOf(story: StoryFile, cwd: string, block: RepoSecondReview | null, headSha: string): void {
  const { meta } = story;
  if (!block || !meta.second_review_sha || meta.second_review_stale_sha === headSha) return;
  const base = conflictBase(meta.base);
  try {
    gitOut(cwd, ["fetch", "origin", base, ...(meta.branch ? [meta.branch] : [])]);
    const stale = highRiskChanged({ repo: cwd, base, reviewedSha: meta.second_review_sha, headSha, paths: block.paths });
    // A newly compared head drops findings a recheck recorded for an older one.
    writeFrontmatter(story.path, { second_review_stale: stale.join(","), second_review_stale_sha: headSha, second_review_findings: null, second_review_stale_error: null });
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    // Logged once per head and message, not on every tick.
    const key = `${headSha}|${why}`;
    if (meta.second_review_stale_error === key) return;
    writeFrontmatter(story.path, { second_review_stale_error: key });
    recordDecision(story, { kind: "second-review", text: `Second Review check couldn't compare ${shortSha(headSha)}: ${why}`, by: "plugin", why: "the second Review staleness check could not read the diff" });
  }
}
