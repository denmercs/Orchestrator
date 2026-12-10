import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Layer, TestCoverage } from "./types.ts";

export type FunctionEntry = { file: string; name: string; start: number; end: number };
export type TestMap = {
  version: 1;
  tests: Record<string, { line: number; functions: string[]; layer?: Layer; runner?: string }>;
  functions: Record<string, FunctionEntry>;
  /** Commit and ISO time the map was last saved at; absent on maps written before freshness was recorded. */
  commit?: string | null;
  builtAt?: string;
};
export type LoadResult = { map: TestMap } | { reason: string };

const FILE = "test-map.json";

export function buildMap(coverage: TestCoverage[], ranges: FunctionEntry[]): TestMap {
  return mergeMap({ version: 1, tests: {}, functions: {} }, coverage, ranges);
}

/** The map without the tests of the given spec files (deleted specs, or specs about to be re-recorded whole). */
export function dropSpecs(map: TestMap, files: Iterable<string>): TestMap {
  const gone = new Set(files);
  const tests = Object.fromEntries(Object.entries(map.tests).filter(([id]) => !gone.has(id.split(" > ")[0])));
  return { ...map, tests };
}

/** Replaces the entries of the tests in `coverage` and the ranges of files in `ranges`. */
export function mergeMap(map: TestMap, coverage: TestCoverage[], ranges: FunctionEntry[]): TestMap {
  const tests = { ...map.tests };
  for (const c of coverage) tests[c.id] = { line: c.line, functions: c.functions, ...(c.layer && { layer: c.layer }), ...(c.runner && { runner: c.runner }) };
  const touched = new Set(ranges.map((r) => r.file));
  const functions: TestMap["functions"] = {};
  for (const [key, f] of Object.entries(map.functions)) if (!touched.has(f.file)) functions[key] = f;
  for (const r of ranges) functions[`${r.file}#${r.name}`] = r;
  return { version: 1, tests, functions };
}

export async function loadMap(dataDir: string): Promise<LoadResult> {
  let text: string;
  try {
    text = await readFile(join(dataDir, FILE), "utf8");
  } catch {
    return { reason: "test map missing" };
  }
  let data: Partial<TestMap> | null;
  try {
    data = JSON.parse(text);
  } catch {
    return { reason: "test map corrupt (invalid JSON)" };
  }
  if (!data || data.version !== 1) return { reason: "test map has a wrong version" };
  if (!data.tests || !data.functions) return { reason: "test map corrupt (missing fields)" };
  return { map: data as TestMap };
}

/** Writes the map; `stamp` records the commit and time it was built so readers can judge its freshness. */
export async function saveMap(dataDir: string, map: TestMap, stamp?: { commit: string | null; builtAt: string }): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, FILE), JSON.stringify(stamp ? { ...map, ...stamp } : map, null, 2) + "\n");
}
