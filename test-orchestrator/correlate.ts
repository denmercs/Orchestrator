import type { Layer, Platform, NotClaimed, PlatformOnly, RootCause, RootCauseLink, TestResult } from "./types.ts";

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

export type Failing = { id: string; layer: Layer; functions: string[]; flow?: string; platform?: Platform };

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
  const e2es = failures.filter((f) => f.layer === "e2e");
  for (const e2e of e2es) {
    let best: { anchor: string; link: RootCauseLink } | undefined;
    for (const anchor of anchors) {
      const via = overlap(e2e.functions, anchor.functions, shared);
      if (!via.length) continue;
      const confidence = via.some((fn) => !shared.has(fn)) ? "high" : "low";
      if (!best || (confidence === "high" && best.link.confidence === "low")) best = { anchor: anchor.id, link: { failure: e2e.id, confidence, via } };
    }
    if (best) links.set(best.anchor, [...(links.get(best.anchor) ?? []), best.link]);
  }
  // Failures with the same flow key as a linked one join its root cause, with the same via and confidence (high links first).
  const joined = new Set([...links.values()].flat().map((l) => l.failure));
  for (const confidence of ["high", "low"] as const) {
    for (const [anchor, mine] of [...links]) {
      for (const link of mine.filter((l) => l.confidence === confidence)) {
        const flow = e2es.find((f) => f.id === link.failure)?.flow;
        if (!flow) continue;
        const twins = e2es.filter((f) => f.flow === flow && !joined.has(f.id));
        for (const t of twins) joined.add(t.id);
        links.set(anchor, [...(links.get(anchor) ?? mine), ...twins.map((t) => ({ failure: t.id, confidence, via: link.via, flow }))]);
      }
    }
  }
  // A flow key failing on 2+ platforms with no failure in a unit root cause is its own low root cause, anchored on its first failure.
  const flowCauses: RootCause[] = [];
  const flows = new Set(e2es.filter((f) => f.flow && !joined.has(f.id)).flatMap((f) => (f.flow ? [f.flow] : [])));
  for (const flow of flows) {
    const group = e2es.filter((f) => f.flow === flow && !joined.has(f.id));
    if (new Set(group.map((f) => f.platform)).size < 2) continue;
    const [first, ...rest] = group;
    flowCauses.push({ failure: first.id, functions: [], flow, links: rest.map((f) => ({ failure: f.id, confidence: "low" as const, via: [], flow })) });
  }
  const unitCauses = anchors.flatMap((a) => {
    const mine = links.get(a.id);
    if (!mine) return [];
    const functions = [...new Set(mine.flatMap((l) => l.via))];
    return [{ failure: a.id, functions: [...functions.filter((fn) => !shared.has(fn)), ...functions.filter((fn) => shared.has(fn))], links: mine }];
  });
  return [...unitCauses, ...flowCauses];
}

/** What the platform-only check needs besides the failures: the passing e2e results, and the platforms that could not run. */
export type PlatformContext = { passes: { flow: string; platform: Platform }[]; notTested: Platform[] };

/**
 * A flow key failing on exactly one platform, in no root cause, that passed on at least one other platform.
 * `passed` lists those platforms in order of first appearance in `context.passes`.
 */
export function platformOnly(failures: Failing[], rootCauses: RootCause[], context: PlatformContext): PlatformOnly[] {
  return loneFailures(failures, rootCauses, context).filter((e) => e.passed.length);
}

/** Like `platformOnly`, but for a lone failure no platform passed while some platforms were not tested: it makes no claim, and says so. */
export function notClaimed(failures: Failing[], rootCauses: RootCause[], context: PlatformContext): NotClaimed[] {
  return loneFailures(failures, rootCauses, context)
    .filter((e) => !e.passed.length && e.notTested.length)
    .map(({ failure, flow, platform, notTested }) => ({ failure, flow, platform, notTested }));
}

// Each flow failing on exactly one platform, in no root cause, with the platforms that passed it.
function loneFailures(failures: Failing[], rootCauses: RootCause[], context: PlatformContext): PlatformOnly[] {
  const inCause = new Set(rootCauses.flatMap((c) => [c.failure, ...c.links.map((l) => l.failure)]));
  const entries: PlatformOnly[] = [];
  for (const flow of new Set(failures.flatMap((f) => (f.layer === "e2e" && f.flow ? [f.flow] : [])))) {
    const group = failures.filter((f) => f.layer === "e2e" && f.flow === flow);
    const [only] = group;
    if (group.length !== 1 || !only.platform || inCause.has(only.id)) continue;
    const passed = [...new Set(context.passes.filter((p) => p.flow === flow && p.platform !== only.platform).map((p) => p.platform))];
    entries.push({ failure: only.id, flow, platform: only.platform, passed, notTested: context.notTested });
  }
  return entries;
}
