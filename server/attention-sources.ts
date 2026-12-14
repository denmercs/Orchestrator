// Collects the Attention list's facts for every story of one harness repo: frontmatter, the story's activity lines,
// its latest Verify run and its coverage snapshot. A story or initiative that cannot be read is skipped.
import { join } from "node:path";
import { BLOCK_CAUSES, type BlockCause } from "../shared/block-cause";
import type { AttentionStory } from "../shared/attention";
import type { CoverageSnapshot } from "../shared/control-room";
import type { VerifyRun } from "../shared/verify";
import { activityFile, readActivity } from "./activity-log";
import { readCoverageSnapshot } from "./coverage-snapshot";
import { PHASES_DIR, dirsIn, initiativesDir, readStoryFiles } from "./harness-layout";
import { readVerifyRuns } from "./verify-store";

export function attentionStories(repo: string): AttentionStory[] {
  const out: AttentionStory[] = [];
  for (const initiative of dirsIn(initiativesDir(repo))) {
    const dir = join(initiativesDir(repo), initiative);
    try {
      const activity = readActivity([activityFile(dir)]);
      for (const phase of dirsIn(join(dir, PHASES_DIR))) {
        try {
          for (const { id, meta } of readStoryFiles(join(dir, PHASES_DIR, phase))) {
            try {
              out.push(storyFacts(repo, initiative, dir, id, meta, activity.filter((e) => e.story === id)));
            } catch {
              // This story is skipped.
            }
          }
        } catch {
          // This phase is skipped.
        }
      }
    } catch {
      // This initiative is skipped.
    }
  }
  return out;
}

function storyFacts(repo: string, initiative: string, dir: string, id: string, meta: Record<string, string>, activity: AttentionStory["activity"]): AttentionStory {
  return attentionStory(repo, initiative, id, meta, activity, readVerifyRuns(dir, id)[0], readCoverageSnapshot(dir, id));
}

/** One story's facts from what is already read: frontmatter, its activity lines, its latest Verify run and its coverage snapshot. */
export function attentionStory(repo: string, initiative: string, id: string, meta: Record<string, string>, activity: AttentionStory["activity"], run: VerifyRun | undefined, snapshot: CoverageSnapshot | null): AttentionStory {
  const scope = run?.scope;
  return {
    repo,
    initiative,
    id,
    title: meta.title || id,
    status: meta.status || "todo",
    blockCause: (BLOCK_CAUSES as readonly string[]).includes(meta.block_cause) ? (meta.block_cause as BlockCause) : null,
    blockedAt: meta.blocked_at || null,
    mergedAt: meta.merged_at || null,
    activity,
    verify: run ? { at: run.at, outOfScope: scope && typeof scope === "object" && Array.isArray(scope.outOfScope) ? scope.outOfScope : [] } : null,
    coverage: snapshot ? { at: snapshot.writtenAt, untestedChanged: snapshot.untestedChanged } : null,
  };
}
