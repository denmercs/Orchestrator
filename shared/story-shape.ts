import { KIT_SOURCE, STEP_PHASES, type PhaseId } from "./pipeline";
import type { LoopStep } from "./initiative-loop";

export const SHAPES = ["feature", "bugfix", "refactor", "perf", "experiment", "subtract"] as const;
export type Shape = (typeof SHAPES)[number];

// The only shape table: shape → drawer phase → kit skill names. Fix inherits Implement's and Diagnose Plan's (STEP_PHASES).
export const SHAPE_SKILLS: Record<Shape, Partial<Record<PhaseId, string[]>>> = {
  feature: { implement: ["tdd"] },
  bugfix: { plan: ["investigate"], implement: ["bugfix"] },
  refactor: { implement: ["refactor"] },
  perf: { plan: ["perf"], implement: ["perf"] },
  experiment: { plan: ["experiment"], implement: ["experiment"] },
  subtract: {},
};

// Shape → Verify check names (run by the Verify gate); a shape with none gets only the phase gate.
export const SHAPE_CHECKS: Record<Shape, string[]> = {
  feature: [],
  bugfix: [],
  refactor: ["tests-pinned", "no-growth"],
  perf: [],
  experiment: [],
  subtract: [],
};

const isShape = (value: unknown): value is Shape => SHAPES.some((shape) => shape === value);

// Missing or unknown reads as feature; a diagnose-track story with no shape reads as bugfix.
export function storyShape(meta: { shape?: string; track?: string }): Shape {
  if (isShape(meta.shape)) return meta.shape;
  return meta.track === "diagnose" ? "bugfix" : "feature";
}

export function shapeSkills(shape: Shape, step: LoopStep): { name: string; source: string }[] {
  return (SHAPE_SKILLS[shape][STEP_PHASES[step]] ?? []).map((name) => ({ name, source: KIT_SOURCE }));
}

export function shapeChecks(shape: Shape): string[] {
  return SHAPE_CHECKS[shape];
}

// The `**Shape:** <shape> — <why>` line Plan writes in `## Plan`; null when absent or not a known shape.
export function planShape(plan: string): { shape: Shape; why: string } | null {
  const match = plan.match(/^\s*\*\*Shape:\*\*\s*(\S+?)\s*(?:[—–-]+\s*(.*))?$/m);
  if (!match || !isShape(match[1])) return null;
  return { shape: match[1], why: (match[2] ?? "").trim() };
}

// A step's extras plus its shape's skills, deduped by name; the drawer's own entry wins.
export function withShapeSkills<T extends { name: string }>(extras: T[], meta: { shape?: string; track?: string }, step: LoopStep): (T | { name: string; source: string })[] {
  const added = shapeSkills(storyShape(meta), step).filter((skill) => !extras.some((extra) => extra.name === skill.name));
  return [...extras, ...added];
}
