import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { assignArm, checkAutoOff, memoryArm } from "./holdout";
import type { MemoryOff } from "../shared/holdout";
import { knownMistakes as pickMistakes, liveBrief, MEMORY_DIR, readMemory, type Flag, type Memory } from "./memory";
import { changedPaths } from "./second-review";
import { planTerms, stepPaths } from "./step-paths";

// Builds the memory brief for one step: S15 picks what to match, S14 `liveBrief` keeps only the
// notes that are eligible now. Pure: the loop passes in the plan, diff and a file reader.

export type StepBriefInput = {
  memory: Memory;
  step: string;
  plan: string;
  storyText: string;
  diff: string[];
  cycle?: number;
  failing?: string;
  read: (path: string) => string | null;
};

// Plan has no diff yet, so it matches areas by name in the story text; every other step matches by paths.
export function stepBrief({
  memory,
  step,
  plan,
  storyText,
  diff,
  cycle,
  failing,
  read,
}: StepBriefInput): { lines: string[]; loaded: string[]; flagged: Flag[] } {
  if (step === "plan") return liveBrief(memory, { step, paths: [], terms: planTerms(storyText, memory.areas) }, { read });
  return liveBrief(memory, { step, paths: stepPaths(step, { plan, diff, cycle, failing }) }, { read });
}

// Notes the brief loaded go on the story as `memory_loaded` (deduped across steps) and `memory_step_loaded` (this step only); flagged citations go to flags.jsonl.
export function recordBrief({
  storyFile,
  root,
  story,
  loaded,
  flagged,
  now = () => new Date(),
}: {
  storyFile: string;
  root: string;
  story: string;
  loaded: string[];
  flagged: Flag[];
  now?: () => Date;
}) {
  if (loaded.length) {
    const had = (frontmatter(readFileSync(storyFile, "utf8")).memory_loaded ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    const ids = [...new Set([...had, ...loaded])];
    writeFrontmatter(storyFile, { memory_loaded: ids.join(", "), memory_step_loaded: loaded.join(", ") });
  } else {
    // An empty brief clears it; the field is absent, not blank, when this step loaded nothing.
    writeFrontmatter(storyFile, { memory_step_loaded: null });
  }
  if (!flagged.length) return;
  const file = join(root, MEMORY_DIR, "flags.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  const at = now().toISOString();
  appendFileSync(file, flagged.map((flag) => `${JSON.stringify({ ...flag, story, at })}\n`).join(""));
}

// A comma-separated frontmatter value as a list; absent or blank is empty.
export const idList = (value: string | undefined) => (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);

// Writes the matched correction ids on the story: a union with what an earlier run wrote, like `memory_loaded`.
export function recordCorrections(storyFile: string, field: "loaded_corrections" | "held_corrections", ids: string[]) {
  if (!ids.length) return;
  const had = idList(frontmatter(readFileSync(storyFile, "utf8"))[field]);
  writeFrontmatter(storyFile, { [field]: [...new Set([...had, ...ids])].join(", ") });
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Seeds a missing memory once per repo root: parallel callers share the in-flight promise. Never throws;
// a failed seed becomes a warning and the step starts without a brief.
export async function ensureMemory(
  root: string,
  seed: (root: string) => Promise<void>,
  inflight: Map<string, Promise<void>>,
): Promise<{ warnings: string[] }> {
  if (existsSync(join(root, MEMORY_DIR))) return { warnings: [] };
  let run = inflight.get(root);
  if (!run) {
    // Promise.resolve().then also turns a synchronous throw in `seed` into a rejection.
    run = Promise.resolve().then(() => seed(root)).finally(() => inflight.delete(root));
    inflight.set(root, run);
  }
  try {
    await run;
    return { warnings: [] };
  } catch (error) {
    return { warnings: [`memory seed failed: ${message(error)}`] };
  }
}

export type StepMemoryInput = {
  root: string;
  worktree: string;
  storyFile: string;
  story: string;
  step: string;
  plan: string;
  storyText: string;
  cycle?: number;
  failing?: string;
  base: string;
  inflight: Map<string, Promise<void>>;
  seed: (root: string) => Promise<void>;
  diffPaths?: (worktree: string, base: string) => string[];
  read?: (path: string) => string | null;
  loadMemory?: (root: string) => Memory;
  autoOff?: (root: string) => Promise<MemoryOff | null>;
  // The repo's `"knownMistakes"` switch; false turns the Plan step's Known mistakes (and the holdout record) off.
  knownMistakes?: boolean;
};

// The whole memory pass for one step: ensure -> read -> diff -> brief -> record. Never throws: any failure
// gives an empty brief and a warning naming the stage, so the step still starts.
export async function stepMemory({
  root,
  worktree,
  storyFile,
  story,
  step,
  plan,
  storyText,
  cycle,
  failing,
  base,
  inflight,
  seed,
  diffPaths = changedPaths,
  read = (path) => {
    try {
      return readFileSync(join(worktree, path), "utf8");
    } catch {
      return null;
    }
  },
  loadMemory = readMemory,
  // Loaded on first use: factory-memory reaches back into the verify programs, which import this module early.
  autoOff = async (dir) => checkAutoOff(dir, (await import("./factory/memory")).repoSource()),
  knownMistakes = true,
}: StepMemoryInput): Promise<{ brief: string[]; mistakes?: string[]; warnings: string[] }> {
  // The holdout arm skips the whole pass: no seed, read, diff or record. An arm that can't be written only
  // warns; the computed arm is used for this step.
  const armWarnings: string[] = [];
  // A repo that is off (sticky record) gets no arm and no brief. A failed check only warns; memory still runs.
  try {
    if (await autoOff(root)) return { brief: [], warnings: [] };
  } catch (error) {
    armWarnings.push(`memory auto-off check failed: ${message(error)}`);
  }
  let arm: ReturnType<typeof memoryArm>;
  try {
    arm = assignArm(storyFile, story, (error) => armWarnings.push(`memory arm failed: ${message(error)}`));
  } catch (error) {
    arm = memoryArm(story);
    armWarnings.push(`memory arm failed: ${message(error)}`);
  }
  if (arm === "holdout") {
    // Plan only reads memory (never seeds) to record the corrections this story was not shown.
    if (step === "plan" && knownMistakes && existsSync(join(root, MEMORY_DIR))) {
      try {
        const held = pickMistakes(loadMemory(root), storyText).map((m) => m.noteId);
        recordCorrections(storyFile, "held_corrections", held);
      } catch (error) {
        armWarnings.push(`memory held corrections failed: ${message(error)}`);
      }
    }
    return { brief: [], warnings: armWarnings };
  }
  const ensured = (await ensureMemory(root, seed, inflight)).warnings;
  const warnings = [...armWarnings, ...ensured];
  const failed = (stage: string, error: unknown) => ({ brief: [], warnings: [...warnings, `memory ${stage} failed: ${message(error)}`] });
  if (ensured.length) return { brief: [], warnings };
  let memory: Memory;
  try {
    memory = loadMemory(root);
  } catch (error) {
    return failed("read", error);
  }
  if (memory.errors.length) warnings.push(`memory has ${memory.errors.length} unreadable note(s)`);
  // Nothing to brief from: skip the diff (and its git call) rather than warn about it.
  if (!memory.areas.length && !memory.notes.length) return { brief: [], warnings };
  let diff: string[] = [];
  if (step !== "plan") {
    try {
      diff = diffPaths(worktree, base);
    } catch (error) {
      return failed("diff", error);
    }
  }
  let brief: ReturnType<typeof stepBrief>;
  try {
    brief = stepBrief({ memory, step, plan, storyText, diff, cycle, failing, read });
  } catch (error) {
    return failed("brief", error);
  }
  try {
    recordBrief({ storyFile, root, story, loaded: brief.loaded, flagged: brief.flagged });
  } catch (error) {
    return failed("record", error);
  }
  if (step !== "plan" || !knownMistakes) return { brief: brief.lines, warnings };
  try {
    const picked = pickMistakes(memory, storyText);
    if (!picked.length) return { brief: brief.lines, warnings };
    recordCorrections(storyFile, "loaded_corrections", picked.map((m) => m.noteId));
    return { brief: brief.lines, mistakes: picked.map((m) => m.line), warnings };
  } catch (error) {
    return { brief: brief.lines, warnings: [...warnings, `memory known mistakes failed: ${message(error)}`] };
  }
}
