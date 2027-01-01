// Agent Memory parity for Factory slices: expected results, merge upkeep, correction capture, and auto-tuning.
// Every hook cleanly no-ops when `<repo>/.harness/memory/` is absent and never fails a seat launch or merge.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { pipelineSettings } from "../shared/pipeline";
import { readSection, type ExpectedResult, type LoopStep } from "../shared/story-method";
import { appendOutcome } from "../shared/story-outcome";
import { retirePromotion } from "./correction-promotion";
import { readFactory, sliceDir } from "./factory-layout";
import { loopRepoRoot } from "./factory-manager";
import { sliceRepoFolder } from "./factory-repo";
import { sliceSpendKey } from "./factory-seat-launch";
import type { TickPaseo } from "./factory-tick";
import { frontmatter, initiativesDir, writeFrontmatter } from "./harness-layout";
import { MEMORY_DIR } from "./memory";
import { mergeUpkeep, type MergeUpkeepInput } from "./memory-upkeep";
import { planFilesIn } from "./plan-files";
import { parseFrontmatter } from "./plan-render";
import type { PrStatus } from "./pr-checks";
import { repoExpectedResult, repoPipelineConfig } from "./repo-pipeline";
import { fileSource, type StoryInput, type TargetSource } from "./repo-targets";
import { actualVsExpected, expectedFor, jsonLine, sameSize, sizeBucket, storyActuals, varianceOf, type StoryNumbers } from "./story-targets";
import { applyTune, planTune, readTuner } from "./tuner";
import { readTuning, tunedReviewRounds } from "./tuning";

export const MERGED_STORY_SNAPSHOT = "story-merged.md";

// Injected memory hooks for Factory merges; real runs wire `realRefreshMemory`, `realDistillMemory`, and `realCaptureCorrections`.
export type FactoryMemoryPorts = {
  refresh?: (root: string, worktree: string) => Promise<unknown>;
  distill?: MergeUpkeepInput["distill"];
  captureCorrections?: (input: { root: string; story: { id: string; path: string }; worktree: string | null; prUrl: string }) => unknown;
  mergeUpkeep?: typeof mergeUpkeep;
};

// The slice's repo root when `.harness/memory/` exists there, else null.
export function factoryMemoryRoot(root: string, slice: FactorySlice): string | null {
  const memoryRoot = sliceRepoFolder(root, slice);
  return existsSync(join(memoryRoot, MEMORY_DIR)) ? memoryRoot : null;
}

// The review-round limit for a Factory slice: tuned `reviewRounds` from `<memoryRoot>/.harness/memory/tuning.json`
// (falling back to the worktree repo root), keeping holdout stories on defaults.
export function factoryReviewRounds(root: string, slice: FactorySlice, arm?: string): number {
  const tuningRoot = factoryMemoryRoot(root, slice) ?? loopRepoRoot(slice.state.worktree, null);
  const fallback = repoPipelineConfig(pipelineSettings.schema.parse({}), slice.state.worktree).reviewRounds;
  return tunedReviewRounds(tuningRoot, fallback, arm);
}

const rowsOf = (ports: Pick<TickPaseo, "cost">) => (ports.cost ? ports.cost.rows() : fileSource().telemetry());

function isInsideDir(path: string, dir: string): boolean {
  const normPath = resolve(path);
  const normDir = resolve(dir);
  return normPath === normDir || normPath.startsWith(`${normDir}${sep}`);
}

// Merged stories for `memoryRoot`: initiative stories plus persisted Factory slice stories targeting the same repo.
export function mergedStoriesFor(factoryRoot: string, memoryRoot: string): StoryInput[] {
  const target = resolve(memoryRoot);
  const initBase = initiativesDir(memoryRoot);
  const out: StoryInput[] = [...fileSource().stories(memoryRoot)];
  const seen = new Set(out.map((s) => `${s.initiative}\0${s.id}\0${s.phase ?? ""}`));

  for (const mission of readFactory(factoryRoot).missions) {
    for (const slice of mission.slices) {
      if (resolve(sliceRepoFolder(factoryRoot, slice)) !== target) continue;
      const snapshot = join(sliceDir(factoryRoot, mission.id, slice.id), MERGED_STORY_SNAPSHOT);
      const storyPath = existsSync(snapshot)
        ? snapshot
        : slice.state.story && existsSync(slice.state.story) && !isInsideDir(slice.state.story, initBase)
          ? slice.state.story
          : null;
      if (!storyPath) continue;
      let text: string;
      try {
        text = readFileSync(storyPath, "utf8");
      } catch {
        continue;
      }
      const meta = frontmatter(text);
      if (meta.status !== "merged") continue;
      const spend = sliceSpendKey(slice);
      const key = `${spend.initiative}\0${spend.story}\0${spend.phase ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        initiative: spend.initiative,
        id: spend.story,
        mergedAt: meta.merged_at ?? slice.state.merged ?? "",
        text,
        ...(spend.phase ? { phase: spend.phase } : {}),
      });
    }
  }
  return out;
}

// The per-repo target source: the repo's initiative stories plus the merged slices kept in its own `.harness/factory`.
export const repoSource = (): TargetSource => ({ ...fileSource(), stories: (repo) => mergedStoriesFor(repo, repo) });

function parseExpected(raw: string | undefined): StoryNumbers | null {
  if (!raw || raw === "null") return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? (value as StoryNumbers) : null;
  } catch {
    return null;
  }
}

// Writes `planned_files`, `expected`, and `expected_n` onto the slice's story when Plan/Diagnose finishes.
// Clean no-op when memory is absent; never throws.
export async function recordFactoryExpected(root: string, slice: FactorySlice, state: string, ports: Pick<TickPaseo, "cost">): Promise<void> {
  const memoryRoot = factoryMemoryRoot(root, slice);
  if (!memoryRoot || !slice.state.story || !existsSync(slice.state.story)) return;
  try {
    const planned = planFilesIn(state).length;
    const bucket = sizeBucket(planned);
    const rows = bucket ? await rowsOf(ports) : [];
    const stories = mergedStoriesFor(root, memoryRoot);
    const expected = bucket ? expectedFor(stories, rows, bucket) : null;
    const n = bucket && expected ? sameSize(stories, bucket).length : null;
    writeFrontmatter(slice.state.story, {
      ...(bucket ? { planned_files: planned } : {}),
      expected: jsonLine(expected),
      ...(n ? { expected_n: n } : {}),
    });
  } catch (error) {
    console.warn("orchestrator: factory story targets (expected) failed", slice.id, error);
  }
}

// Builds `## Expected result` for Implement, Review, and Fix seats.
// Clean no-op when memory is absent, repo opts out (`"expectedResult": false`), or story is in the holdout arm.
export async function factoryExpectedResult(
  root: string,
  slice: FactorySlice,
  step: LoopStep,
  ports: Pick<TickPaseo, "cost">,
): Promise<ExpectedResult | null> {
  if (!["implement", "review", "fix"].includes(step)) return null;
  const memoryRoot = factoryMemoryRoot(root, slice);
  if (!memoryRoot || !slice.state.story || !existsSync(slice.state.story)) return null;
  if (!repoExpectedResult(slice.state.worktree || memoryRoot)) return null;
  try {
    const text = readFileSync(slice.state.story, "utf8");
    const meta = parseFrontmatter(text).meta;
    const expected = parseExpected(meta.expected);
    if (meta.memory_arm === "holdout" || !expected || expected.costUsd === null || expected.reviewRounds === null) return null;
    const spend = sliceSpendKey(slice);
    const actual = storyActuals({ initiative: spend.initiative, id: spend.story, mergedAt: "", text }, await rowsOf(ports));
    const n = Number(meta.expected_n);
    return {
      costUsd: expected.costUsd,
      reviewRounds: expected.reviewRounds,
      files: Number(meta.planned_files),
      ...(n > 0 ? { n } : {}),
      actual: { costUsd: actual.costUsd, reviewRounds: actual.reviewRounds, fixAttempts: actual.fixAttempts },
    };
  } catch (error) {
    console.warn("orchestrator: factory story targets (expected result) failed", slice.id, error);
    return null;
  }
}

// Records a failed review round in `## Outcome` so story targets and correction capture see accurate review rounds and findings.
export function recordFactoryReviewFailed(root: string, slice: FactorySlice, round: number, worktreeState: string): void {
  if (!factoryMemoryRoot(root, slice) || !slice.state.story || !existsSync(slice.state.story)) return;
  try {
    const findings = readSection(worktreeState, "Review findings").split("\n");
    const next = appendOutcome(readFileSync(slice.state.story, "utf8"), { kind: "review-failed", round, findings });
    writeFileSync(slice.state.story, next, "utf8");
  } catch (error) {
    console.warn("orchestrator: factory review outcome failed", slice.id, error);
  }
}

// Runs the auto-tuner after a Factory slice merge, matching Initiative Loop rules (holdout excluded, protected keys refused).
async function autoTuneFactory(factoryRoot: string, memoryRoot: string, slice: FactorySlice, ports: Pick<TickPaseo, "cost">, mergedAt: string): Promise<void> {
  try {
    const stories = mergedStoriesFor(factoryRoot, memoryRoot);
    const rows = await rowsOf(ports);
    let state = readTuner(memoryRoot);
    const action = planTune(stories, state, rows, readTuning(memoryRoot).overrides);
    applyTune(memoryRoot, action, state, mergedAt);
    if (action.kind === "keep") {
      state = readTuner(memoryRoot);
      applyTune(memoryRoot, planTune(stories, state, rows, readTuning(memoryRoot).overrides), state, mergedAt);
    }
  } catch (error) {
    console.warn("orchestrator: factory auto-tuner failed", slice.id, error);
  }
}

// Runs Agent Memory merge upkeep, variance recording, auto-tuner, promotion retirement, and correction capture when a Factory slice merges.
// Clean no-op when `<repo>/.harness/memory/` is absent; never throws or fails a merge.
export async function onFactorySliceMerged(
  root: string,
  slice: FactorySlice,
  ports: Pick<TickPaseo, "cost" | "memory">,
  pr: PrStatus,
  mergedAt: string,
): Promise<void> {
  const memoryRoot = factoryMemoryRoot(root, slice);
  if (!memoryRoot) return;
  const { id, mission, state } = slice;
  const spend = sliceSpendKey(slice);
  const storyKey = `${spend.initiative}/${spend.story}`;
  const worktree = state.worktree && existsSync(state.worktree) ? state.worktree : null;
  const hasStory = Boolean(state.story && existsSync(state.story));
  const snapshotPath = join(sliceDir(root, mission, id), MERGED_STORY_SNAPSHOT);

  let base = "origin/main";
  let discoveredFrom: string | undefined;

  // 1. Outcome, Actual vs expected variance, and persistent story snapshot (survives workspace archive).
  if (hasStory) {
    try {
      const mergedText = appendOutcome(readFileSync(state.story, "utf8"), { kind: "merged" });
      const meta = parseFrontmatter(mergedText).meta;
      if (meta.base) base = meta.base;
      discoveredFrom = meta.discovered_from;
      const expected = parseExpected(meta.expected);
      const rows = await rowsOf(ports);
      const actual = storyActuals({ initiative: spend.initiative, id: spend.story, mergedAt: meta.merged_at ?? mergedAt, text: mergedText }, rows);
      writeFileSync(state.story, actualVsExpected(mergedText, actual, expected), "utf8");
      writeFrontmatter(state.story, { variance: expected ? jsonLine(varianceOf(actual, expected)) : "null" });
      if (!isInsideDir(state.story, initiativesDir(memoryRoot))) {
        writeFileSync(snapshotPath, readFileSync(state.story, "utf8"), "utf8");
      }
    } catch (error) {
      console.warn("orchestrator: factory story targets (variance) failed", id, error);
    }
  }

  // 2. Memory upkeep (re-verify citations, apply flags/reports, refresh seeded notes, distill unverified).
  if (hasStory) {
    try {
      const runUpkeep = ports.memory?.mergeUpkeep ?? mergeUpkeep;
      const refresh = ports.memory?.refresh;
      const { warnings } = await runUpkeep({
        root: memoryRoot,
        worktree,
        story: storyKey,
        storyFile: state.story,
        base,
        now: mergedAt,
        mergeCommit: pr.mergeCommit,
        refresh: refresh && ((wt) => refresh(memoryRoot, wt)),
        distill: ports.memory?.distill,
        log: (line) => console.warn("orchestrator: memory distill:", line),
      });
      for (const warning of warnings) console.warn("orchestrator:", warning, id);
    } catch (error) {
      console.warn("orchestrator: factory memory upkeep failed", id, error);
    }
  }

  // 3. Auto-tuner (judges open trials and nudges one bounded setting when 12+ non-holdout stories run over expected).
  await autoTuneFactory(root, memoryRoot, slice, ports, mergedAt);

  // 4. Retire promoted correction if this slice came from one.
  if (discoveredFrom) {
    try {
      retirePromotion(memoryRoot, discoveredFrom, pr.url);
    } catch (error) {
      console.warn("orchestrator: retiring the promoted correction failed", id, error);
    }
  }

  // 5. Correction capture (runs in the background, never blocking or failing the merge).
  const capture = ports.memory?.captureCorrections;
  const capturePath = hasStory ? state.story : existsSync(snapshotPath) ? snapshotPath : null;
  if (capture && capturePath) {
    const warn = (error: unknown) => console.warn("orchestrator: factory correction capture failed", id, error);
    try {
      void Promise.resolve(capture({ root: memoryRoot, story: { id: spend.story, path: capturePath }, worktree, prUrl: pr.url })).catch(warn);
    } catch (error) {
      warn(error);
    }
  }
}
