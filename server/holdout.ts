// The 1-in-4 memory holdout: which stories run without the memory brief. Read-only reporting, not a gate.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ActivityEntry } from "../shared/control-room";
import { MIN_PER_ARM, memoryOff, type ArmPair, type ArmStats, type MemoryArm, type MemoryOff, type ProviderSc, type RepoComparison, type ScCriterion, type ScReport } from "../shared/holdout";
import { readOutcome } from "../shared/story-outcome";
import { rowMatchesStory, type TelemetryRow } from "./context-telemetry";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { MEMORY_DIR } from "./memory";
import type { StoryInput, TargetSource } from "./repo-targets";
import { storyActuals } from "./story-targets";

const isArm = (value: string | undefined): value is MemoryArm => value === "memory" || value === "holdout";

// 1 story in 4 is held out: the first 4 bytes of sha1(key) mod 4. The key is `<initiative>/<story id>`, since
// story ids like `S1` repeat across initiatives.
export function memoryArm(key: string): MemoryArm {
  const n = createHash("sha1").update(key).digest().readUInt32BE(0);
  return n % 4 === 0 ? "holdout" : "memory";
}

// The story's arm as `assignArm` would decide it, without writing it to the file.
export function readArm(storyFile: string, key: string): MemoryArm {
  const head = frontmatter(readFileSync(storyFile, "utf8"));
  if (isArm(head.memory_arm)) return head.memory_arm;
  return head.memory_loaded ? "memory" : memoryArm(key);
}

// The story's arm, written to its frontmatter once. An existing valid `memory_arm` is kept so a rerun stays in
// its arm; a story that already loaded notes is `memory`, since it has seen them; otherwise the seed decides.
// A file that can't be read throws; one that can't be written still returns the decided arm and reports the error.
export function assignArm(storyFile: string, key: string, onWriteError?: (error: unknown) => void): MemoryArm {
  const head = frontmatter(readFileSync(storyFile, "utf8"));
  if (isArm(head.memory_arm)) return head.memory_arm;
  const arm = readArm(storyFile, key);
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
export function storyTokens(story: StoryInput, rows: TelemetryRow[]) {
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

// A repo's merged stories split by arm. Stories without a valid `memory_arm`, and stories that are not merged,
// are left out.
function armGroups(stories: StoryInput[]): Record<MemoryArm, StoryInput[]> {
  const arms: Record<MemoryArm, StoryInput[]> = { memory: [], holdout: [] };
  for (const story of stories) {
    const head = frontmatter(story.text);
    if (head.status === "merged" && isArm(head.memory_arm)) arms[head.memory_arm].push(story);
  }
  return arms;
}

// The provider that ran most of the story's turns (the part before any `/model`), ties alphabetical; "unknown"
// when no turn row of the story names one. A cross-provider review round adds rows but rarely outnumbers the main provider.
export function storyProvider(story: StoryInput, rows: TelemetryRow[]): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.event !== "turn" || !row.provider || !rowMatchesStory(row, { initiative: story.initiative, story: story.id, phase: story.phase })) continue;
    const provider = row.provider.split("/")[0];
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked.length ? ranked[0][0] : "unknown";
}

// Both arms over a repo's merged stories. Success is a first-time Review pass with CI green and no fixes.
export function armComparison(stories: StoryInput[], rows: TelemetryRow[]): ArmPair {
  const arms = armGroups(stories);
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

export { MIN_PER_ARM };

// Extra review rounds (rounds above the first) are down at least 30%; with no extra rounds in the holdout, memory needs none.
const roundsDown = (a: number, b: number) => (b <= 0 ? a <= 0 : a <= 0.7 * b);

// The pass bar from the initiative, mapped onto ArmStats. Returns one plain line per missed criterion; a
// criterion where either arm has no value is not judged.
export function passBar({ memory, holdout }: ArmPair): string[] {
  const missed: string[] = [];
  const both = (pick: (s: ArmStats) => number | null) => {
    const a = pick(memory);
    const b = pick(holdout);
    return a === null || b === null ? null : { a, b };
  };
  const success = both((s) => s.success);
  if (success && success.a < success.b) missed.push("Task success is lower with memory");
  const exploration = both((s) => s.exploration);
  if (exploration && exploration.a > 0.9 * exploration.b) missed.push("Exploration tokens are not at least 10% lower with memory");
  const rounds = both((s) => s.rounds);
  if (rounds) {
    const extra = { a: rounds.a - 1, b: rounds.b - 1 };
    if (!roundsDown(extra.a, extra.b)) missed.push("Extra review rounds are not at least 30% lower with memory");
  }
  const tokens = both((s) => s.tokens);
  if (tokens && tokens.a > 1.05 * tokens.b) missed.push("Tokens per story are higher with memory");
  const fixes = both((s) => s.fixes);
  if (fixes && fixes.a > fixes.b) missed.push("More CI fixes with memory");
  return missed;
}

// The outcome criteria SC-1 to SC-4 per arm. A criterion reads "not enough data yet" while either arm has fewer
// than MIN_PER_ARM merged stories or a value is missing on either side. SC-4 reads `entries`: a story involved a
// human when it has a `you` line (`who` or `by`), and that is a HITL exception when it also has an alert line.
export function scReport(stories: StoryInput[], rows: TelemetryRow[], entries: ActivityEntry[]): ScReport {
  const arms = armGroups(stories);
  const { memory, holdout } = armComparison(stories, rows);
  const enough = memory.n >= MIN_PER_ARM && holdout.n >= MIN_PER_ARM;
  const judge = (a: number | null, b: number | null, met: (a: number, b: number) => boolean): ScCriterion => ({
    memory: a,
    holdout: b,
    verdict: !enough || a === null || b === null ? "not enough data yet" : met(a, b) ? "met" : "missed",
  });
  const cost = (arm: MemoryArm) => median(present(arms[arm].map((story) => storyActuals(story, rows).costUsd)));
  const extra = (rounds: number | null) => (rounds === null ? null : rounds - 1);
  const memoryExtra = extra(memory.rounds);
  const holdoutExtra = extra(holdout.rounds);
  const linesFor = (story: StoryInput) => entries.filter((entry) => entry.initiative === story.initiative && entry.story === story.id);
  const humanStories = (arm: MemoryArm) => arms[arm].filter((story) => linesFor(story).some((entry) => entry.who === "you" || entry.by === "you"));
  const human = { memory: humanStories("memory"), holdout: humanStories("holdout") };
  const share = (arm: MemoryArm) => (arms[arm].length === 0 ? null : 1 - human[arm].length / arms[arm].length);
  const outside = (arm: MemoryArm) => human[arm].filter((story) => !linesFor(story).some((entry) => entry.kind === "alert")).length;
  return {
    n: { memory: memory.n, holdout: holdout.n },
    sc1: judge(cost("memory"), cost("holdout"), (a, b) => a <= 0.7 * b),
    sc2: judge(memoryExtra, holdoutExtra, roundsDown),
    sc3: judge(memory.success, holdout.success, (a, b) => a >= b),
    sc4: { ...judge(share("memory"), share("holdout"), (a) => a >= 0.9), outside: { memory: outside("memory"), holdout: outside("holdout") } },
  };
}

// SC-1 to SC-4 per provider: the merged stories are grouped by `storyProvider` and each group is judged on its own
// (its own n and "not enough data yet"). Providers sort alphabetically with "unknown" last; no stories give one empty "unknown" group.
export function scByProvider(stories: StoryInput[], rows: TelemetryRow[], entries: ActivityEntry[]): ProviderSc[] {
  const groups = new Map<string, StoryInput[]>();
  for (const story of Object.values(armGroups(stories)).flat()) {
    const provider = storyProvider(story, rows);
    groups.set(provider, [...(groups.get(provider) ?? []), story]);
  }
  if (groups.size === 0) groups.set("unknown", []);
  const rank = (provider: string) => (provider === "unknown" ? 1 : 0);
  return [...groups]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([provider, group]) => ({ provider, ...scReport(group, rows, entries) }));
}

const offFile = (root: string) => join(root, MEMORY_DIR, "auto-off.json");

// The repo's off record, or null when there is none. An unreadable or invalid file throws.
export function readMemoryOff(root: string): MemoryOff | null {
  let text: string;
  try {
    text = readFileSync(offFile(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return memoryOff.parse(JSON.parse(text));
}

// Sticky: an existing record is returned untouched, without reading telemetry. Otherwise, once both arms have
// MIN_PER_ARM merged stories and the pass bar is missed, the record is written and returned. Delete the file to retry.
export async function checkAutoOff(root: string, source: TargetSource, now: () => Date = () => new Date()): Promise<MemoryOff | null> {
  const existing = readMemoryOff(root);
  if (existing) return existing;
  const stories = source.stories(root);
  // Arm sizes don't depend on telemetry, so count first and skip reading the file until both arms are big enough.
  const sizes = armComparison(stories, []);
  if (sizes.memory.n < MIN_PER_ARM || sizes.holdout.n < MIN_PER_ARM) return null;
  const pair = armComparison(stories, await source.telemetry());
  const missed = passBar(pair);
  if (!missed.length) return null;
  const off: MemoryOff = { at: now().toISOString(), ...pair, missed };
  mkdirSync(dirname(offFile(root)), { recursive: true });
  writeFileSync(offFile(root), `${JSON.stringify(off, null, 2)}\n`);
  return off;
}

// A bad off file must not hide the repo's card block, so it reads as no record here.
function safeOff(root: string): MemoryOff | null {
  try {
    return readMemoryOff(root);
  } catch {
    return null;
  }
}

// Every repo's comparison, for repos with at least one armed merged story. A repo whose stories can't be read is left out.
export async function readHoldout(repos: string[], source: TargetSource): Promise<{ repos: RepoComparison[] }> {
  const rows = await source.telemetry();
  const out: RepoComparison[] = [];
  for (const repo of repos) {
    try {
      const pair = armComparison(source.stories(repo), rows);
      if (pair.memory.n + pair.holdout.n > 0) out.push({ repo, ...pair, off: safeOff(repo) });
    } catch {
      // An unreadable repo has no card block; the others still show.
    }
  }
  return { repos: out };
}
