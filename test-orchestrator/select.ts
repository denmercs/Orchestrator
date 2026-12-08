import { MODULE } from "./functions.ts";
import type { FunctionRange } from "./functions.ts";
import type { TestMap } from "./map.ts";
import type { Layer } from "./types.ts";

/**
 * One changed file with its changed functions and their current line ranges (from the current source;
 * `<module>` for lines outside any function). `removed` is a file deleted or renamed away.
 */
export type FileChange = { file: string; functions: FunctionRange[]; removed?: boolean };
export type SelectedTest = { id: string; file: string; line: number; layer: Layer };
export type LayerFilters = Record<Layer, string[]>;
export type Uncovered = { file: string; name: string; start: number; end: number };
export type Selection =
  | { fullRun: string }
  | { tests: SelectedTest[]; filters: LayerFilters; uncovered: Uncovered[]; changedFunctions: number };

export const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const SPEC = /\.(?:spec|test)\.[^.]+$/;
const fileOf = (id: string) => id.split(" > ")[0];

/**
 * Pure: picks the tests to run for `changes`, or says why everything must run. `tests` are the mapped tests
 * that will run; `filters` are what to hand the runner: `file:line` for a test picked by function, and the
 * bare file for a changed spec, because an edit moves the stored lines and may add tests the map lacks.
 */
export function select(map: TestMap | undefined, changes: FileChange[], specFiles?: ReadonlySet<string>): Selection {
  if (!map) return { fullRun: "no test map yet" };
  const allIds = Object.keys(map.tests);
  const testFiles = new Set(allIds.map(fileOf));
  // A removed spec's tests stay in the map until the core prunes them; they must never be handed to the runner,
  // because a line filter on a missing file makes Vitest throw.
  const removedSpecs = new Set(changes.filter((c) => c.removed && testFiles.has(c.file)).map((c) => c.file));
  const ids = allIds.filter((id) => !removedSpecs.has(fileOf(id)));
  const isSpec = (file: string) => testFiles.has(file) || !!specFiles?.has(file) || SPEC.test(file);

  for (const c of changes) {
    if (!CODE.test(c.file)) return { fullRun: `${c.file} is not JS or TS, so any test may depend on it` };
    if (!c.removed && isSpec(c.file) && !testFiles.has(c.file)) return { fullRun: `new test file ${c.file} is not in the test map` };
  }

  const picked = new Set<string>();
  const wholeFiles = new Set<string>();
  const uncovered: Uncovered[] = [];
  const changed = new Set<string>();
  for (const c of changes) {
    if (isSpec(c.file)) {
      // A removed spec has no tests left to run.
      if (!c.removed) {
        wholeFiles.add(c.file);
        for (const id of ids) if (fileOf(id) === c.file) picked.add(id);
      }
      continue;
    }
    // A deleted or renamed-away source file breaks whatever imported it, so it counts as a module change.
    const functions = c.removed ? [{ name: MODULE, start: 1, end: 1 }] : c.functions;
    for (const fn of functions) {
      const key = `${c.file}#${fn.name}`;
      if (changed.has(key)) continue;
      changed.add(key);
      const running = ids.filter((id) =>
        map.tests[id].functions.some((f) => (fn.name === MODULE ? f.startsWith(`${c.file}#`) : f === key)),
      );
      for (const id of running) picked.add(id);
      if (!running.length) uncovered.push({ file: c.file, name: fn.name, start: fn.start, end: fn.end });
    }
  }
  const tests = ids.filter((id) => picked.has(id)).map((id) => ({ id, file: fileOf(id), line: map.tests[id].line, layer: map.tests[id].layer ?? "unit" }));
  const filters: LayerFilters = { unit: [], e2e: [] };
  for (const layer of ["unit", "e2e"] as const) {
    const mine = tests.filter((t) => t.layer === layer);
    const whole = [...wholeFiles].filter((file) => mine.some((t) => t.file === file));
    filters[layer] = [...whole, ...mine.filter((t) => !wholeFiles.has(t.file)).map((t) => `${t.file}:${t.line}`)];
  }
  return { tests, filters, uncovered, changedFunctions: changed.size };
}
