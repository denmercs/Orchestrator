import type { TestMap } from "./map.ts";

/** Pure: the non-shared functions that the failed unit tests ran (shared utilities would explain nearly every e2e test). */
export function failingFunctions(
  failedUnitIds: string[],
  functionsOf: (id: string) => string[] | undefined,
  shared: ReadonlySet<string>,
): Set<string> {
  const failing = new Set<string>();
  for (const id of failedUnitIds) for (const fn of functionsOf(id) ?? []) if (!shared.has(fn)) failing.add(fn);
  return failing;
}

/**
 * Pure: splits e2e filters into those to run and those that depend on failing code (the mapped test runs a failing function).
 * A bare-file filter (a changed spec) and a filter with no map entry are always kept.
 */
export function dependents(
  e2eFilters: string[],
  failing: ReadonlySet<string>,
  map: TestMap,
): { kept: string[]; skipped: { id: string; functions: string[] }[] } {
  const kept: string[] = [];
  const skipped: { id: string; functions: string[] }[] = [];
  const byFilter = new Map<string, [string, TestMap["tests"][string]]>();
  for (const entry of Object.entries(map.tests)) {
    const key = `${entry[0].split(" > ")[0]}:${entry[1].line}`;
    if (!byFilter.has(key)) byFilter.set(key, entry);
  }
  for (const filter of e2eFilters) {
    const hit = filter.includes(":") ? byFilter.get(filter) : undefined;
    const functions = hit ? [...new Set(hit[1].functions)].filter((fn) => failing.has(fn)) : [];
    if (hit && functions.length) skipped.push({ id: hit[0], functions });
    else kept.push(filter);
  }
  return { kept, skipped };
}
