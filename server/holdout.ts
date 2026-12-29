// The 1-in-4 memory holdout: which stories run without the memory brief. Read-only reporting, not a gate.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ArmPair, ArmStats, MemoryArm, RepoComparison } from "../shared/holdout";
import { readOutcome } from "../shared/story-outcome";
import type { TelemetryRow } from "./context-telemetry";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import type { StoryInput, TargetSource } from "./repo-targets";

const isArm = (value: string | undefined): value is MemoryArm => value === "memory" || value === "holdout";

// 1 story in 4 is held out: the first 4 bytes of sha1(key) mod 4. The key is `<initiative>/<story id>`, since
// story ids like `S1` repeat across initiatives.
export function memoryArm(key: string): MemoryArm {
  const n = createHash("sha1").update(key).digest().readUInt32BE(0);
  return n % 4 === 0 ? "holdout" : "memory";
}

// The story's arm, written to its frontmatter once. An existing valid `memory_arm` is kept so a rerun stays in
// its arm; a story that already loaded notes is `memory`, since it has seen them; otherwise the seed decides.
// A file that can't be read throws; one that can't be written still returns the decided arm and reports the error.
export function assignArm(storyFile: string, key: string, onWriteError?: (error: unknown) => void): MemoryArm {
  const head = frontmatter(readFileSync(storyFile, "utf8"));
  if (isArm(head.memory_arm)) return head.memory_arm;
  const arm = head.memory_loaded ? "memory" : memoryArm(key);
  try {
    writeFrontmatter(storyFile, { memory_arm: arm });
  } catch (error) {
    if (!onWriteError) throw error;
    onWriteError(error);
  }
  return arm;
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// One story's tokens (sum of `used` on its turn rows) and exploration tokens (each agent's last
// `explore.chars` over 4, summed); null when the story has no matching rows.
function storyTokens(story: StoryInput, rows: TelemetryRow[]) {
  const mine = rows.filter((row) => row.initiative === story.initiative && row.story === story.id);
  const turns = mine.filter((row) => row.event === "turn");
  const lastChars = new Map<string, number>();
  for (const row of turns) if (row.explore) lastChars.set(row.agentId, row.explore.chars);
  return {
    tokens: turns.length ? turns.reduce((sum, row) => sum + (row.used ?? 0), 0) : null,
    exploration: lastChars.size ? [...lastChars.values()].reduce((sum, chars) => sum + chars / 4, 0) : null,
  };
}

const present = (values: (number | null)[]) => values.filter((value): value is number => value !== null);

// Both arms over a repo's merged stories. Stories without a valid `memory_arm`, and stories that are not
// merged, are left out. Success is a first-time Review pass with CI green and no fixes.
export function armComparison(stories: StoryInput[], rows: TelemetryRow[]): ArmPair {
  const arms: Record<MemoryArm, StoryInput[]> = { memory: [], holdout: [] };
  for (const story of stories) {
    const head = frontmatter(story.text);
    if (head.status === "merged" && isArm(head.memory_arm)) arms[head.memory_arm].push(story);
  }
  const stats = (group: StoryInput[]): ArmStats => {
    const outcomes = group.map((story) => readOutcome(story.text));
    const tokens = group.map((story) => storyTokens(story, rows));
    return {
      n: group.length,
      success: mean(outcomes.map((o) => (o.reviewRounds === 0 && o.fixAttempts === 0 ? 1 : 0))),
      tokens: median(present(tokens.map((t) => t.tokens))),
      exploration: median(present(tokens.map((t) => t.exploration))),
      rounds: mean(outcomes.map((o) => o.reviewRounds + 1)),
      fixes: mean(outcomes.map((o) => o.fixAttempts)),
    };
  };
  return { memory: stats(arms.memory), holdout: stats(arms.holdout) };
}

// Every repo's comparison, for repos with at least one armed merged story. A repo whose stories can't be read is left out.
export async function readHoldout(repos: string[], source: TargetSource): Promise<{ repos: RepoComparison[] }> {
  const rows = await source.telemetry();
  const out: RepoComparison[] = [];
  for (const repo of repos) {
    try {
      const pair = armComparison(source.stories(repo), rows);
      if (pair.memory.n + pair.holdout.n > 0) out.push({ repo, ...pair });
    } catch {
      // An unreadable repo has no card block; the others still show.
    }
  }
  return { repos: out };
}
