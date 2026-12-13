import { basename, dirname } from "node:path";
import type { LoopHost } from "../../shared/loop-host";
import { conflictFixerPrompt, baseBranch as conflictBase } from "../../shared/story-method";
import { writeFrontmatter } from "../harness-layout";
import { MARK } from "../story-steps";
import type { Initiative, StoryFile } from "./common";
import type { LoopContext } from "./context";
import { stepAgentConfig } from "./steps";

// Starts one agent to merge the base into a conflicted story's branch, resolve, test, commit and push, and
// records it as `conflict_fixer`. It doesn't run on the chain: the button calls it inside `ctx.serial`, and the
// tick (already on the chain) calls it through `recover`. A fixer that is still running refuses a second.
export async function startConflictFixer(
  ctx: LoopContext,
  loopHost: LoopHost,
  init: Initiative,
  story: StoryFile,
): Promise<{ agentId: string | null; error: string | null }> {
  const fail = (error: string) => ({ agentId: null, error });
  const { meta } = story;
  if (!meta.workspace || !meta.worktree || !meta.branch) return fail(`${story.id} has no workspace.`);
  if (meta.conflict_fixer) {
    const status = (await loopHost.refreshSession(meta.conflict_fixer))?.status;
    if (status === "running" || status === "initializing") return fail("A conflict fixer is already running");
  }
  const agentConfig = await stepAgentConfig(ctx, loopHost, await ctx.readConfig(), "fix", meta.worktree, init.root, init.slug);
  if (!agentConfig) return fail("Couldn't read the agent config.");
  try {
    const agent = await loopHost.startStepAgent(meta.workspace, {
      title: `${MARK} ${story.id} · Fix conflicts — ${meta.title || story.id}`.slice(0, 60),
      config: agentConfig,
      prompt: conflictFixerPrompt(meta.branch, conflictBase(meta.base)),
      labels: {
        kind: "conflict-fixer",
        "loop-repo": init.root,
        "loop-initiative": init.slug,
        "loop-phase": basename(dirname(dirname(story.path))),
        "loop-story": story.id,
      },
    });
    writeFrontmatter(story.path, { conflict_fixer: agent.id });
    return { agentId: agent.id, error: null };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
