import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { innermost } from "./functions.ts";
import type { Layer, TestCoverage } from "./types.ts";

export type FunctionEntry = { file: string; name: string; start: number; end: number };
export type TestMap = {
  version: 1;
  tests: Record<string, { line: number; functions: string[]; layer?: Layer; runner?: string; blocks?: string[] }>;
  functions: Record<string, FunctionEntry>;
  /** Per file, the line spans no test ran inside functions that ran; present only when a test recorded block data. */
  blocks?: Record<string, [number, number, number?][]>;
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
  for (const c of coverage) tests[c.id] = { line: c.line, functions: c.functions, ...(c.layer && { layer: c.layer }), ...(c.runner && { runner: c.runner }), ...(c.blocks && { blocks: c.blocks }) };
  const touched = new Set(ranges.map((r) => r.file));
  const functions: TestMap["functions"] = {};
  for (const [key, f] of Object.entries(map.functions)) if (!touched.has(f.file)) functions[key] = f;
  for (const r of ranges) functions[`${r.file}#${r.name}`] = r;
  const blocks = unrunBlocks(tests, functions);
  return { version: 1, tests, functions, ...(blocks && { blocks }) };
}

/** A span is never run when every test that ran the function around it also lists it as unrun. */
function unrunBlocks(tests: TestMap["tests"], functions: TestMap["functions"]): TestMap["blocks"] | undefined {
  // A span's identity leaves out the edge flags, so runners that flag the same block differently still agree. Keys without a `~` tail
  // (stored before the identity existed) are identified by file and lines. Each span is parsed once; flags are OR'd per identity.
  const parseSpan = (span: string) => {
    const m = /^(.+?):(\d+)-(\d+)(?:@([se]+))?(~\d+:\d+-\d+)?$/.exec(span);
    if (!m) return undefined;
    const bits = (m[4]?.includes("s") ? 1 : 0) + (m[4]?.includes("e") ? 2 : 0);
    return { id: m[5] ? `${m[1]}${m[5]}` : span, file: m[1], start: Number(m[2]), end: Number(m[3]), bits };
  };
  const entries = Object.values(tests).map((t) => ({ blocks: new Set<string>(), functions: t.functions }));
  const spans = new Map<string, NonNullable<ReturnType<typeof parseSpan>>>();
  Object.values(tests).forEach((t, i) => {
    for (const span of t.blocks ?? []) {
      const p = parseSpan(span);
      if (!p) continue;
      entries[i].blocks.add(p.id);
      const seen = spans.get(p.id);
      spans.set(p.id, seen ? { ...seen, bits: seen.bits | p.bits } : p);
    }
  });
  if (!spans.size) return undefined;
  const byFile = new Map<string, FunctionEntry[]>();
  for (const f of Object.values(functions)) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  const ranBy = new Map<string, (typeof entries)[number][]>();
  for (const t of entries) for (const key of new Set(t.functions)) ranBy.set(key, [...(ranBy.get(key) ?? []), t]);
  const out: Record<string, [number, number, number?][]> = {};
  for (const [id, { file, start, end, bits }] of [...spans].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const around = innermost(start, byFile.get(file) ?? []);
    const ran = around ? (ranBy.get(`${file}#${around.name}`) ?? []) : entries.filter((t) => t.blocks.has(id));
    if (!ran.length || !ran.every((t) => t.blocks.has(id))) continue;
    // Flags: 1 when the first line ran partly (the block starts after code on it), 2 when the last line did.
    let spans = out[file];
    if (spans == null) {
      spans = [];
      out[file] = spans;
    }
    spans.push(bits ? [start, end, bits] : [start, end]);
  }
  return Object.keys(out).length ? out : undefined;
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
  if (data?.version !== 1) return { reason: "test map has a wrong version" };
  if (!data.tests || !data.functions) return { reason: "test map corrupt (missing fields)" };
  return { map: data as TestMap };
}

/** Writes the map; `stamp` records the commit and time it was built so readers can judge its freshness. */
export async function saveMap(dataDir: string, map: TestMap, stamp?: { commit: string | null; builtAt: string }): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, FILE), `${JSON.stringify(stamp ? { ...map, ...stamp } : map, null, 2)}\n`);
}
