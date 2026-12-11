import type { CoverageAnswer, CoverageFile, CoverageFilters, CoveragePageView, CoverageLine, CoverageRow, Gutter, RerunView } from "./control-room";

export const DEFAULT_FILTERS: CoverageFilters = { scope: "all", layer: "both", sort: "untested-changed" };

/** The gutter under a layer filter: "Both" keeps it; "Unit"/"E2E" count a line tested only when a test of that layer covers it. */
const gutterFor = (l: CoverageLine, layer: CoverageFilters["layer"]): Gutter =>
  layer === "both" || l.gutter !== "tested" && l.gutter !== "half" ? l.gutter : l.tests.some((t) => t.layer === layer) ? l.gutter : "untested";

/** One row per file: % tested is tested code lines over lines with a circle; a file with no code is grouped "not code" with no %. Filtered by scope and layer, then sorted. */
export const coverageRows = (files: CoverageFile[], filters: CoverageFilters = DEFAULT_FILTERS): CoverageRow[] => {
  const rows = files
    .filter((f) => filters.scope === "all" || (f.lines ?? []).some((l) => l.changed))
    .map((f): CoverageRow => {
      const lines = (f.lines ?? []).map((l) => ({ changed: l.changed, gutter: gutterFor(l, filters.layer) }));
      const circled = lines.filter((l) => l.gutter !== null);
      const tested = circled.filter((l) => l.gutter === "tested" || l.gutter === "half").length;
      const code = f.code && circled.length > 0;
      return {
        path: f.path,
        group: code ? "code" : "not code",
        pct: code ? Math.round((tested / circled.length) * 100) : null,
        tested,
        codeLines: circled.length,
        untestedChanged: lines.filter((l) => l.changed && l.gutter === "untested").length,
      };
    });
  const byPath = (a: CoverageRow, b: CoverageRow) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const order: Record<CoverageFilters["sort"], (a: CoverageRow, b: CoverageRow) => number> = {
    "untested-changed": (a, b) => b.untestedChanged - a.untestedChanged || byPath(a, b),
    pct: (a, b) => (a.pct ?? Infinity) - (b.pct ?? Infinity) || byPath(a, b),
    path: byPath,
  };
  return rows.sort(order[filters.sort]);
};

export type CodeLineView = {
  n: number;
  text: string;
  gutter: Gutter;
  changed: boolean;
  /** The accessible name of the gutter cell. */
  label: string;
  popover: { state: "tested" | "untested" | "half" | "not code"; fn: string | null; tests: CoverageLine["tests"]; branches: string | null };
};

const STATE_WORDS = { tested: "tested", untested: "not tested", half: "half tested", "not code": "not code" } as const;

/** One cell per line for the code view: the gutter under the layer filter, the accessible name, and the popover data (only tests of the filtered layer). */
export const codeView = (file: CoverageFile, layer: CoverageFilters["layer"] = "both"): CodeLineView[] =>
  (file.lines ?? []).map((l) => {
    const gutter = gutterFor(l, layer);
    const state = gutter ?? "not code";
    const tests = layer === "both" ? l.tests : l.tests.filter((t) => t.layer === layer);
    const label = ["Line " + l.n, ...(l.changed ? ["changed"] : []), STATE_WORDS[state], ...(gutter === "half" && l.branches ? [l.branches] : []), ...(l.fn && gutter ? ["in " + l.fn] : [])].join(", ");
    return { n: l.n, text: l.text, gutter, changed: l.changed, label, popover: { state, fn: l.fn, tests, branches: gutter === "half" ? l.branches : null } };
  });

/** Whether n and N also stop on changed half-tested lines. */
export type JumpOptions = { half: boolean };

/** The line numbers of every changed-and-untested line (and changed half line when `half` is on), in order: the stops of n and N. */
export const targetLines = (lines: CodeLineView[], opts: JumpOptions = { half: false }): number[] =>
  lines.filter((l) => l.changed && (l.gutter === "untested" || (opts.half && l.gutter === "half"))).map((l) => l.n);

/** The line number of the next (or previous) changed-and-untested line after `from`, wrapping around; null when there is none. `from` null starts before the first line. */
export const nextUntested = (lines: CodeLineView[], from: number | null, dir: "next" | "prev", opts: JumpOptions = { half: false }): number | null => {
  const targets = targetLines(lines, opts);
  if (targets.length === 0) return null;
  if (dir === "next") return targets.find((n) => from === null || n > from) ?? targets[0];
  return [...targets].reverse().find((n) => from === null || n < from) ?? targets[targets.length - 1];
};

/** Where n and N go from each line (and from `start`, when no line is focused), so the page holds no navigation rule. */
export type Jumps = Record<string, { next: number | null; prev: number | null }>;

/** The file route's answer: the reader's answer plus the first file's cells and where n / N go from each line, so the page only draws them. */
export const coverageFile = (answer: CoverageAnswer, layer: CoverageFilters["layer"] = "both", opts: JumpOptions = { half: false }): CoverageAnswer & { cells: CodeLineView[]; jumps: Jumps } => {
  const viewed = answer.files[0] ? codeView(answer.files[0], layer) : [];
  // Yellow belongs to block maps: a function map never has half lines, so any that appear read as tested.
  const cells = answer.granularity === "block" ? viewed : viewed.map((c) => (c.gutter === "half" ? { ...c, gutter: "tested" as const, popover: { ...c.popover, state: "tested" as const, branches: null } } : c));
  const from = (n: number | null) => ({ next: nextUntested(cells, n, "next", opts), prev: nextUntested(cells, n, "prev", opts) });
  return { ...answer, cells, jumps: { start: from(null), ...Object.fromEntries(cells.map((c) => [String(c.n), from(c.n)])) } };
};

/** "20 min ago" for a time before `now`. */
const ago = (at: string, now: Date) => {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60000));
  return minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`;
};

const noteFor = (granularity: CoverageAnswer["granularity"]) =>
  granularity === "function" ? "● means the function ran, not that this line was checked." : "● means the line ran in every branch, yellow means half tested: a branch on the line never ran.";

/** The whole page view from the reader's answer (null while it is loading): header, state with its message, and the rows. Archived beats no-code-changes, which beats stale. */
export const coveragePage = (answer: CoverageAnswer | null, filters: CoverageFilters = DEFAULT_FILTERS, run: RerunView = { state: "idle", reason: null, disabled: null }, now: Date = new Date()): CoveragePageView => {
  const view = pageOf(answer, filters, run, now);
  // A run going or failed speaks in the header, whatever else the page shows.
  if (run.state === "running") return { ...view, header: "Running tests…" };
  if (run.state === "failed") return { ...view, header: `Rerun failed (exit ${run.exitCode ?? "?"})` };
  return view;
};

const pageOf = (answer: CoverageAnswer | null, filters: CoverageFilters, run: RerunView, now: Date): CoveragePageView => {
  const rerun: RerunView = run;
  const base = { header: "Coverage", message: null, note: null, granularity: "function" as const, builtAt: null, filters, rows: [], rerun };
  if (!answer) return { ...base, state: "loading", message: "Loading coverage…" };
  if (!answer.map) {
    const missing = answer.reason === null || answer.reason === "test map missing";
    return missing ? { ...base, state: "no-map", message: "No test map in this checkout yet" } : { ...base, state: "corrupt", message: answer.reason };
  }
  const commit = answer.map.commit;
  const builtAt = answer.map.builtAt;
  const header = `Coverage from ${commit ? "commit " + commit.slice(0, 7) : "an unknown commit"}${builtAt ? ", " + ago(builtAt, now) : ""} · ${answer.granularity}-level`;
  const shown = { ...base, header, note: noteFor(answer.granularity), granularity: answer.granularity, builtAt: answer.map.builtAt, rows: coverageRows(answer.files, filters) };
  if (answer.source === "snapshot") return { ...shown, rerun: { ...rerun, disabled: "worktree archived" }, state: "archived", message: "Archived snapshot: the worktree is gone, so this cannot be rerun." };
  if (answer.files.every((f) => !f.code)) return { ...shown, state: "no-code-changes", message: "No code changes in this story" };
  if (answer.files.some((f) => f.stale)) return { ...shown, state: "stale", message: "Map is stale: a file changed after the map's commit" };
  return { ...shown, state: "ready", message: commit ? null : "Freshness unknown: the map has no commit" };
};
