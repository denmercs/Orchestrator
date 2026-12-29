import type { Note } from "./memory";
import { planPaths } from "./plan-paths";

// Picks the paths a step's memory brief is matched against. Pure: the loop passes in the
// diff and the failing-check text, so nothing here touches fs or git.

export type StepPathInput = { plan: string; diff: string[]; cycle?: number; failing?: string };

// Diff paths first, in diff order, then the `## Plan` paths, each once.
// Implement's first cycle has no diff worth reading yet, so it takes the plan alone.
export function stepPaths(step: string, { plan, diff, cycle, failing }: StepPathInput): string[] {
  const fromPlan = planPaths(plan).map((p) => p.path);
  if (step === "implement") return unique(cycle !== undefined && cycle >= 2 ? [...diff, ...fromPlan] : fromPlan);
  if (step === "review") return unique(diff);
  if (step === "fix") {
    const named = diff.filter((path) => appearsIn(path, failing ?? ""));
    return unique(named.length ? named : diff);
  }
  return [];
}

// A path appears when it isn't glued to a longer name: `/home/runner/server/a.ts:12` holds
// `server/a.ts`, `data.ts` doesn't hold `a.ts`.
function appearsIn(path: string, text: string): boolean {
  return new RegExp(`(?<![\\w.-])${escapeRegExp(path)}(?![\\w/-])`).test(text);
}

// The areas a story touches, by name: an area matches when its slug, a glob's deepest literal
// folder or a glob's file stem shows up in the text as a whole word (`-` counts as part of a word).
export function planTerms(storyText: string, areas: Pick<Note, "slug" | "globs">[]): string[] {
  return areas
    .filter((area) => terms(area).some((t) => new RegExp(`(?<![\\w-])${escapeRegExp(t)}(?![\\w-])`, "i").test(storyText)))
    .map((area) => area.slug);
}

function terms({ slug, globs }: Pick<Note, "slug" | "globs">): string[] {
  const out = [slug];
  for (const glob of globs) {
    const segments = glob.split("/");
    const wild = segments.findIndex((s) => /[*?[{]/.test(s));
    const literal = wild === -1 ? segments : segments.slice(0, wild);
    if (wild === -1) {
      const last = literal.pop() ?? "";
      const stem = last.replace(/\.[^.]*$/, "");
      if (stem) out.push(stem);
    }
    const folder = literal[literal.length - 1];
    if (folder) out.push(folder);
  }
  return out;
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
