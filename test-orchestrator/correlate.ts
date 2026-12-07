import type { Layer, RootCause, RootCauseLink, TestResult } from "./types.ts";

// A function is a shared utility (d6) when more than this share of the mapped tests run it.
const SHARED_SHARE = 0.25;

/** The id the coverage and the test map use for a test: `<file> > <name>`. */
export const testIdOf = (result: Pick<TestResult, "file" | "name">) => `${result.file} > ${result.name}`;

/** The functions that more than 25% of the mapped tests run. With no tests there are none. */
export function sharedFunctions(tests: Record<string, { functions: string[] }>): Set<string> {
  const counts = new Map<string, number>();
  for (const { functions } of Object.values(tests)) for (const fn of new Set(functions)) counts.set(fn, (counts.get(fn) ?? 0) + 1);
  const limit = Object.keys(tests).length * SHARED_SHARE;
  return new Set([...counts].filter(([, count]) => count > limit).map(([fn]) => fn));
}

export type Failing = { id: string; layer: Layer; functions: string[] };

// Functions in both lists, the ones no shared utility explains first.
function overlap(a: string[], b: string[], shared: ReadonlySet<string>): string[] {
  const inB = new Set(b);
  const common = [...new Set(a)].filter((fn) => inB.has(fn));
  return [...common.filter((fn) => !shared.has(fn)), ...common.filter((fn) => shared.has(fn))];
}

/**
 * Each unit failure anchors a root cause, and each e2e failure links to the unit failure it shares functions with:
 * high when the overlap holds a function that is not a shared utility, low when it is shared functions only.
 * An e2e failure takes its best link (high over low, then the first unit failure). Failures with no link are left out.
 */
export function correlate(failures: Failing[], shared: ReadonlySet<string>): RootCause[] {
  const anchors = failures.filter((f) => f.layer === "unit");
  const links = new Map<string, RootCauseLink[]>();
  for (const e2e of failures.filter((f) => f.layer === "e2e")) {
    let best: { anchor: string; link: RootCauseLink } | undefined;
    for (const anchor of anchors) {
      const via = overlap(e2e.functions, anchor.functions, shared);
      if (!via.length) continue;
      const confidence = via.some((fn) => !shared.has(fn)) ? "high" : "low";
      if (!best || (confidence === "high" && best.link.confidence === "low")) best = { anchor: anchor.id, link: { failure: e2e.id, confidence, via } };
    }
    if (best) links.set(best.anchor, [...(links.get(best.anchor) ?? []), best.link]);
  }
  return anchors.filter((a) => links.has(a.id)).map((a) => {
    const mine = links.get(a.id)!;
    const functions = [...new Set(mine.flatMap((l) => l.via))];
    return { failure: a.id, functions: [...functions.filter((fn) => !shared.has(fn)), ...functions.filter((fn) => shared.has(fn))], links: mine };
  });
}
