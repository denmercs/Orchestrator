import { checkStepOutput } from "../shared/step-output";
import { finishedCycles, MARKERS, readMarker, writeMarker, type LoopStep } from "../shared/story-method";
import { writeFileSync } from "node:fs";
import { stateFile, type Initiative, type StoryFile } from "./initiative-loop/common";
import type { LoopContext } from "./initiative-loop/context";
import { recover } from "./recovery";
import { scopeInputOf } from "./plan-files";
import { changedPaths } from "./runtime-evidence";
import { scopeCheck } from "./verify-scope";

// The format problems in a finished step's output: the pure `checkStepOutput`, plus, at Implement done when the plan has a
// `**Files:**` list, the changed files outside the plan that no readable `## Scope changes` bullet names by full path.
export function stepOutputProblems(worktree: string, step: LoopStep, state: string, meta: Record<string, string>): string[] {
  const problems = checkStepOutput(step, state, finishedCycles(meta));
  if (step !== "implement" || readMarker(state).marker !== MARKERS.implementDone) return problems;
  const input = scopeInputOf(worktree);
  if (input.files === null) return problems;
  const { outOfScope } = scopeCheck({ changed: changedPaths(worktree, meta.base || "origin/main"), planned: input.files, explained: input.explained });
  if (outOfScope.length) {
    problems.push(
      `Changed files outside the plan: ${outOfScope.join(", ")}. Revert them, or list each under \`## Scope changes\` by its full repo-relative path with a reason.`,
    );
  }
  if (input.unreadable.length) {
    problems.push(`These \`## Scope changes\` notes have no readable reason: ${input.unreadable.join(", ")}. Write \`- \`path\`: reason\`.`);
  }
  return problems;
}

// Bad output at turn end: the step's marker goes back to `<step>-running` and the same agent is nudged with the problems
// (one line each). The policy counts it in `cause_tally` and blocks `bad-output` once the retries are used up. False when
// the nudge could not be sent, so a turn end can stall the step for the tick to act on.
export async function retryBadOutput(ctx: LoopContext, story: StoryFile, step: LoopStep, state: string, problems: string[], loop: { init: Initiative; phaseDir: string }): Promise<boolean> {
  writeFileSync(stateFile(story.meta.worktree as string), writeMarker(state, `${step}-running`), "utf8");
  return recover(ctx, story, "bad-output", {
    reason: problems.join("\n"), blockReason: `bad output: ${problems.join(" ")}`, kind: "step", turn: "idle", alive: true, loop,
  });
}
