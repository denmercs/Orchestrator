import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LoopStep } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { defaultTree, KIND_STEPS, parseTree, type LoopTree, type PhaseKind, type TreePhase } from "../shared/loop-tree";

// Pure helpers for walking a story's loop tree. A phase has an id (identity) and a kind (behaviour); the kind
// maps to the built-in step that owns its prompts and markers. A custom phase has none.
export const behaviourStep = (kind: PhaseKind): LoopStep | null => KIND_STEPS[kind];

export const phaseOf = (tree: LoopTree, id: string): TreePhase | null => tree.phases.find((p) => p.id === id) ?? null;

export const startPhase = (tree: LoopTree, track: "story" | "bug"): TreePhase | null => phaseOf(tree, tree.start[track]);

// Where a phase hands off on pass or fail; null ends the run (or the phase is unknown).
export const edge = (tree: LoopTree, id: string, outcome: "pass" | "fail"): string | null => {
  const phase = phaseOf(tree, id);
  return (outcome === "pass" ? phase?.onPass : phase?.onFail) ?? null;
};

// The phase the PR's CI watcher starts on a failing head: where the open-pr phase's onFail points.
export const fixPhase = (tree: LoopTree): TreePhase | null => {
  const to = tree.phases.find((p) => p.kind === "open-pr")?.onFail;
  return to ? phaseOf(tree, to) : null;
};

// The tree a story runs is its snapshot in the worktree. No snapshot, or one that can't be used, runs the fallback.
const snapshotFile = (worktree: string) => path.join(worktree, ".harness", "loop-tree.json");

// Parsed snapshots by file, valid while the file's mtime and size are unchanged (a tick reads a story's tree many times).
const parsed = new Map<string, { stamp: string; tree: LoopTree }>();

export function storyTree(worktree: string, fallback: LoopTree): LoopTree {
  const file = snapshotFile(worktree);
  let stamp = "";
  try {
    const stat = statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    parsed.delete(file);
  }
  const cached = parsed.get(file);
  if (stamp && cached?.stamp === stamp) return cached.tree;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      console.warn(`Loop tree snapshot ${file} can't be read; using the default tree.`, error);
    }
    return fallback;
  }
  try {
    const { tree, errors } = parseTree(JSON.parse(raw));
    if (tree) {
      if (stamp) parsed.set(file, { stamp, tree });
      return tree;
    }
    console.warn(`Loop tree snapshot ${file} is invalid; using the default tree. ${errors.join(" ")}`);
  } catch (error) {
    console.warn(`Loop tree snapshot ${file} is not JSON; using the default tree.`, error);
  }
  return fallback;
}

export function writeStoryTree(worktree: string, tree: LoopTree): void {
  const file = snapshotFile(worktree);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tree, null, 2), "utf8");
}

// Snapshots the repo's saved tree into the worktree (none saved: nothing written) and names the step the story
// starts on: the tree's start phase for the track, behaving as its kind, else the built-in default.
// `phase` is the start phase when a saved tree names one (its id is what the story carries); the built-in default has none.
export function beginStory(
  worktree: string,
  saved: LoopTree | null | undefined,
  track: "story" | "bug",
): { step: LoopStep; phase: TreePhase | null; blocked?: string } {
  const fallback = track === "bug" ? "diagnose" : "plan";
  if (!saved) return { step: fallback, phase: null };
  writeStoryTree(worktree, saved);
  const phase = startPhase(saved, track);
  const step = phase && behaviourStep(phase.kind);
  if (phase && step && step !== "pr" && step !== "fix") return { step, phase };
  // `blocked` says why a saved start phase can't run: a custom, open-pr or fix-ci kind, or an id the tree lacks.
  const why = phase ? `Phase ${phase.label} can't start a story${step ? "" : "; custom phases run from S4"}` : `The tree has no ${track} start phase`;
  return { step: fallback, phase: null, blocked: why };
}

// The id of the tree's open-pr phase: what a story carries once its PR is open.
export const prPhaseId = (tree: LoopTree): string => tree.phases.find((p) => p.kind === "open-pr")?.id ?? "pr";

// The built-in step a session's labels stand for: its `loop-kind` through the kind map, else `loop-step`.
export function labelStep(labels: Record<string, string>): string {
  const kind = labels["loop-kind"] as PhaseKind | undefined;
  return (kind && KIND_STEPS[kind]) || labels["loop-step"] || "";
}

const NO_TREE: LoopTree = { start: { story: "", bug: "" }, phases: [] };

// The phase `id` of the story's snapshot, or null when it has none (default tree, or an id the snapshot lacks): the
// built-in step then runs exactly as before.
export const snapshotPhase = (worktree: string, id: string): TreePhase | null => phaseOf(storyTree(worktree, NO_TREE), id);

// The tree a story with no snapshot runs: the built-in one. Its edges and ids do not depend on the repo's settings.
const DEFAULT_TREE = defaultTree({ phases: DEFAULT_PHASES } as Parameters<typeof defaultTree>[0]);
export const treeOf = (worktree: string): LoopTree => storyTree(worktree, DEFAULT_TREE);

// The built-in step a story's phase id behaves as, through its tree. "" for a custom phase (it has none); an id
// the tree lacks is returned as it is (the default tree's ids are the step names).
export function stepOf(worktree: string | undefined, id: string | undefined): string {
  const phase = worktree && id ? phaseOf(treeOf(worktree), id) : null;
  return phase ? (behaviourStep(phase.kind) ?? "") : (id ?? "");
}
