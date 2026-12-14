import { readFileSync } from "node:fs";
import type { RepoVerify } from "../shared/repo-pipeline";
import { VERIFY_STATUS_CONTEXT, verifyStatusOf } from "../shared/verify";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { recordDecision } from "./decision-log";
import { type Initiative, type StoryFile } from "./initiative-loop/common";
import { postCommitStatus } from "./pr-checks";
import { readVerifyRuns } from "./verify-store";

type Status = ReturnType<typeof verifyStatusOf> | { state: "pending"; description: string };

// Posts `orchestrator/verify` on `sha` once per state: the attempt is recorded in `verify_status` whether or not it worked,
// so a failed post (no permission, offline) logs one warning and is not retried every tick. It never throws.
export async function postVerifyStatus(story: StoryFile, cwd: string, sha: string, status: Status): Promise<void> {
  const key = `${status.state} ${sha}`;
  let recorded: string | undefined;
  try {
    recorded = frontmatter(readFileSync(story.path, "utf8")).verify_status;
  } catch {
    return;
  }
  if (recorded === key) return;
  writeFrontmatter(story.path, { verify_status: key });
  try {
    await postCommitStatus(cwd, sha, status.state, VERIFY_STATUS_CONTEXT, status.description);
  } catch (error) {
    recordDecision(story, { kind: "note", text: `Couldn't post ${VERIFY_STATUS_CONTEXT} on GitHub: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, by: "plugin", why: "the GitHub status post failed" });
  }
}

// The stored verdict for the PR head, posted on the first tick the head is on GitHub (the Verify node runs before the PR exists).
export async function syncVerifyStatus(init: Initiative, story: StoryFile, config: RepoVerify, cwd: string, headSha: string): Promise<void> {
  if (!config.githubStatus) return;
  // A rerun on this head has posted `pending`; the earlier verdict must not overwrite it while it runs.
  try {
    const meta = frontmatter(readFileSync(story.path, "utf8"));
    if ((meta.verify === "running" || meta.verify === "queued") && meta.verify_sha === headSha) return;
  } catch {
    return;
  }
  const run = readVerifyRuns(init.dir, story.id).find((item) => item.sha === headSha);
  if (run) await postVerifyStatus(story, cwd, headSha, verifyStatusOf(run));
}
