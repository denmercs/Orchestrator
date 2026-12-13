// Reads the test orchestrator's JSON files as a data contract. It never imports test-orchestrator/.
import type { CoverageFile, CoverageLine, CoverageView, Gutter } from "../shared/control-room";
import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type FnRange = { name: string; start: number; end: number };
export type MapData = {
  version: 1;
  tests: Record<string, { line: number; functions: string[]; layer?: "unit" | "e2e"; runner?: string }>;
  functions: Record<string, { file: string; name: string; start: number; end: number }>;
  commit?: string | null;
  builtAt?: string;
  /** Never-run line spans per file, 1-based and inclusive (block coverage). Flags: 1 = the first line ran partly, 2 = the last line did. */
  blocks?: Record<string, [number, number, number?][]>;
};
// Re-declared from test-orchestrator/types.ts (history.jsonl and last-failures.json are a data contract, not an import).
export type HistoryResult = { testId: string; status: "passed" | "failed" | "skipped"; failureId?: string };
export type HistoryRun = { at: string; kind: string; commit: string | null; codeHash: string | null; results: HistoryResult[] };
export type LastFailure = { file: string; name: string };
export type LineTest = CoverageLine["tests"][number];
export type FileLine = { n: number; text: string; gutter: Gutter; fn: string | null; tests: LineTest[]; branches?: string | null };

// The last runs at the newest code hash that count toward the flaky mark (the orchestrator's window, copied).
const flakyRuns = 20;

/** Ids of tests with both outcomes in the last 20 runs at the newest run's code hash. */
export function flakyTests(history: HistoryRun[]): Set<string> {
  const hash = history.at(-1)?.codeHash;
  if (!hash) return new Set();
  const seen = new Map<string, Set<string>>();
  for (const run of history.filter((r) => r.codeHash === hash).slice(-flakyRuns)) {
    for (const r of run.results) {
      if (r.status === "skipped") continue;
      seen.set(r.testId, (seen.get(r.testId) ?? new Set()).add(r.status));
    }
  }
  return new Set([...seen].filter(([, s]) => s.size > 1).map(([id]) => id));
}

/** Last status per test: its result in the newest history run that has it, else failed when only last-failures lists it. */
export function lastStatus(history: HistoryRun[], failures: LastFailure[]): Map<string, LineTest["last"]> {
  const last = new Map<string, LineTest["last"]>();
  for (const run of history) for (const r of run.results) last.set(r.testId, r.status);
  for (const f of failures) {
    const id = `${f.file} > ${f.name}`;
    if (!last.has(id)) last.set(id, "failed");
  }
  return last;
}

const splitLines = (text: string) => text.replace(/\r?\n$/, "").split(/\r?\n/);

/** One flag per line of the text: false for blank and comment-only lines (a small scanner, not the parser). */
export function codeLines(text: string): boolean[] {
  let inBlock = false;
  return splitLines(text).map((raw) => {
    let rest = raw.trim();
    if (inBlock) {
      const end = rest.indexOf("*/");
      if (end < 0) return false;
      inBlock = false;
      rest = rest.slice(end + 2).trim();
    }
    for (;;) {
      if (rest === "" || rest.startsWith("//")) return false;
      if (rest.startsWith("*")) return false;
      if (!rest.startsWith("/*")) return true;
      const end = rest.indexOf("*/", 2);
      if (end < 0) {
        inBlock = true;
        return false;
      }
      rest = rest.slice(end + 2).trim();
    }
  });
}

/** The smallest function range holding the line (the rule of innermost() in the orchestrator, copied). */
export function innermostFn<T extends FnRange>(line: number, fns: T[]): T | undefined {
  let best: T | undefined;
  for (const f of fns) {
    if (line < f.start || line > f.end) continue;
    if (!best || f.end - f.start < best.end - best.start) best = f;
  }
  return best;
}

/** Each line of a file with its gutter: tested/untested inside a mapped function, null for non-code or unmapped lines. */
export function fileLines(path: string, text: string, map: MapData, history: HistoryRun[] = [], failures: LastFailure[] = []): FileLine[] {
  const flaky = flakyTests(history);
  const last = lastStatus(history, failures);
  const fns = Object.entries(map.functions)
    .filter(([, f]) => f.file === path)
    .map(([key, f]) => ({ key, name: f.name, start: f.start, end: f.end }));
  const isCode = codeLines(text);
  const spans = map.blocks?.[path] ?? [];
  return splitLines(text).map((lineText, i) => {
    const n = i + 1;
    const fn = isCode[i] ? innermostFn(n, fns) : undefined;
    if (!fn) return { n, text: lineText, gutter: null, fn: null, tests: [] };
    const tests = Object.entries(map.tests)
      .filter(([, t]) => t.functions.includes(fn.key))
      .map(([id, t]): LineTest => ({ id, layer: t.layer ?? "unit", last: last.get(id) ?? null, flaky: flaky.has(id) }));
    if (tests.length === 0) return { n, text: lineText, gutter: "untested", fn: fn.name, tests };
    // Block level: a line every unrun block covers is untested; a line an unrun block only starts or ends on part-way is half tested.
    let touching = 0;
    let whole = false;
    for (const [a, b, flags = 0] of spans) {
      if (n < a || n > b) continue;
      const partial = (n === a && (flags & 1) !== 0) || (n === b && (flags & 2) !== 0);
      if (partial) touching++;
      else whole = true;
    }
    if (whole) return { n, text: lineText, gutter: "untested", fn: fn.name, tests };
    if (touching > 0) return { n, text: lineText, gutter: "half", fn: fn.name, tests, branches: `1 of ${touching + 1} branches` };
    return { n, text: lineText, gutter: "tested", fn: fn.name, tests };
  });
}

const dataDirName = ".test-orchestrator";
const maxReadBytes = 1024 * 1024;

export type SafeRead = { text: string } | { reason: string };
export type CoverageData = { map: MapData; history: HistoryRun[]; failures: LastFailure[] } | { reason: string };

/** Reads a text file only when it is a regular file of at most 1 MB inside the checkout; otherwise says why not. */
export async function safeRead(checkout: string, relPath: string): Promise<SafeRead> {
  const root = resolve(checkout);
  const full = resolve(root, relPath);
  const rel = relative(root, full);
  const outside = (r: string) => r === "" || r === ".." || r.startsWith(".." + sep) || isAbsolute(r);
  if (outside(rel)) return { reason: "path is outside the checkout" };
  try {
    // Symlinks are followed by stat and readFile, so check the real paths too.
    if (outside(relative(await realpath(root), await realpath(full)))) return { reason: "path is outside the checkout" };
    const info = await stat(full);
    if (!info.isFile()) return { reason: "not a regular file" };
    if (info.size > maxReadBytes) return { reason: "file is over 1 MB" };
    return { text: await readFile(full, "utf8") };
  } catch {
    return { reason: "file cannot be read" };
  }
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Changed new-side lines per file from `git diff -U0` text (the rule of parseDiff in the orchestrator, copied); deleted files are left out. */
function parseChangedLines(text: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let current: Set<number> | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of text.split(/\r?\n/)) {
    // A hunk body can hold lines that look like headers, so count its lines off first.
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === "\\") continue;
      if (mark === "-" && oldLeft > 0) { oldLeft--; continue; }
      if (mark === "+" && newLeft > 0) { newLeft--; continue; }
      oldLeft = newLeft = 0;
    }
    if (line.startsWith("diff --git ")) {
      current = undefined;
    } else if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      current = path === "/dev/null" ? undefined : new Set();
      if (current) files.set(path.replace(/^b\//, ""), current);
    } else if (current) {
      const hunk = HUNK.exec(line);
      if (!hunk) continue;
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      const start = Number(hunk[3]);
      // A pure deletion marks the line now sitting where the removed lines were.
      if (newLeft === 0) current.add(start + 1);
      else for (let i = 0; i < newLeft; i++) current.add(start + i);
    }
  }
  return files;
}

/** Changed line numbers per file: `git diff -U0 <base>...HEAD` in the checkout. */
export function changedLines(checkout: string, base: string): Promise<Map<string, Set<number>>> {
  return new Promise((done, fail) => {
    execFile("git", ["diff", "-U0", "--no-color", "--no-ext-diff", `${base}...HEAD`], { cwd: checkout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? fail(new Error(`git diff failed: ${stderr.trim() || error.message}`)) : done(parseChangedLines(stdout)),
    );
  });
}

const codeExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const isCodeFile = (path: string) => codeExtensions.has(extname(path).toLowerCase());

/** The coverage view of a checkout: with a `base` (a story) the files of its diff, without one every file the map has functions for. */
export async function coverageView(opts: { checkout: string; base: string | null; source: CoverageView["source"]; path?: string }): Promise<CoverageView> {
  const { checkout, base, source, path: only } = opts;
  const view = (map: CoverageView["map"], reason: string | null, files: CoverageFile[], granularity: CoverageView["granularity"] = "function"): CoverageView => ({ source, granularity, map, reason, files });
  const data = await readCoverageData(checkout);
  if ("reason" in data) return view(null, data.reason, []);
  const { map, history, failures } = data;
  const freshness = { commit: map.commit ?? null, builtAt: map.builtAt ?? null };
  let changed = new Map<string, Set<number>>();
  if (base !== null) {
    try {
      changed = await changedLines(checkout, base);
    } catch (error) {
      return view(freshness, error instanceof Error ? error.message : "git diff failed", []);
    }
  }
  const paths = base !== null ? [...changed.keys()] : [...new Set(Object.values(map.functions).map((f) => f.file))];
  const files: CoverageFile[] = [];
  for (const path of paths.sort()) {
    if (only !== undefined && path !== only) continue;
    if (!isCodeFile(path)) {
      files.push({ path, code: false, pct: null, untestedChanged: 0 });
      continue;
    }
    const got = await safeRead(checkout, path);
    if (!("text" in got)) continue;
    const marks = changed.get(path);
    const lines: CoverageLine[] = fileLines(path, got.text, map, history, failures).map((l) => ({ ...l, changed: marks?.has(l.n) ?? false, branches: l.branches ?? null }));
    const gutters = lines.filter((l) => l.gutter !== null);
    const tested = gutters.filter((l) => l.gutter === "tested" || l.gutter === "half").length;
    files.push({
      path,
      code: true,
      pct: gutters.length === 0 ? null : Math.round((tested / gutters.length) * 100),
      untestedChanged: lines.filter((l) => l.changed && l.gutter === "untested").length,
      lines,
    });
  }
  return view(freshness, null, files, map.blocks ? "block" : "function");
}

/** The runs in a history.jsonl text; a torn or bad line is skipped. */
export function parseHistory(text: string): HistoryRun[] {
  const history: HistoryRun[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      history.push(JSON.parse(line) as HistoryRun);
    } catch {
      // a torn or bad line is skipped
    }
  }
  return history;
}

/** The test map (with the loader's reasons), history runs (bad lines skipped) and last failures from `<checkout>/.test-orchestrator/`. */
export async function readCoverageData(checkout: string): Promise<CoverageData> {
  const read = (name: string) => readFile(join(checkout, dataDirName, name), "utf8").catch(() => null);
  const mapText = await read("test-map.json");
  if (mapText === null) return { reason: "test map missing" };
  let data: Partial<MapData> | null;
  try {
    data = JSON.parse(mapText);
  } catch {
    return { reason: "test map corrupt (invalid JSON)" };
  }
  if (!data || data.version !== 1) return { reason: "test map has a wrong version" };
  if (!data.tests || !data.functions) return { reason: "test map corrupt (missing fields)" };
  const history = parseHistory((await read("history.jsonl")) ?? "");
  let failures: LastFailure[] = [];
  try {
    const parsed: unknown = JSON.parse((await read("last-failures.json")) ?? "[]");
    if (Array.isArray(parsed)) failures = parsed as LastFailure[];
  } catch {
    // unreadable last-failures counts as none
  }
  return { map: data as MapData, history, failures };
}
