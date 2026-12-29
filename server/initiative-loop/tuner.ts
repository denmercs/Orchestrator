import { fileSource } from "../repo-targets";
import { applyTune, planTune, readTuner } from "../tuner";
import { readTuning } from "../tuning";
import { type Initiative, type StoryFile } from "./common";
import type { LoopContext } from "./context";
import { rowsOf } from "./story-targets";

// After a merge (`mergedAt` is the time `recordMerged` wrote), lets the auto-tuner act on the repo's merged stories. Never throws: a failure is a warning, not a failed merge.
export async function autoTune(ctx: LoopContext, init: Initiative, story: StoryFile, mergedAt: string): Promise<void> {
  try {
    const stories = fileSource().stories(init.root);
    const rows = await rowsOf(ctx);
    const now = mergedAt;
    let state = readTuner(init.root);
    const action = planTune(stories, state, rows, readTuning(init.root).overrides);
    applyTune(init.root, action, state, now);
    // A keep is not a change, so a new trial may start in the same merge; plan once more and no further.
    if (action.kind === "keep") {
      state = readTuner(init.root);
      applyTune(init.root, planTune(stories, state, rows, readTuning(init.root).overrides), state, now);
    }
  } catch (error) {
    console.warn("orchestrator: auto-tuner failed", story.id, error);
  }
}
