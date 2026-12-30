import type { Scenario } from "./debrief-coverage";
import type { Hunk } from "./debrief-git";
import { must } from "../shared/must";
import { highlightLines, isHighlighted } from "./debrief-highlight";

// The code reader's line model (see CONTEXT.md, "Debrief renderer"). Pure: no git, no html yet.

// n is the line number in head, o the one in base; null on the side where the line does not exist.
export type ReaderLine = { n: number | null; o: number | null; s: "same" | "add" | "del"; text: string };

const CONTEXT = 3;

// Same rule as `lineCountAt`: a trailing newline does not start another line.
function splitLines(text: string) {
  if (text === "") return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

// Head's lines in order with each hunk's removed lines just before its added ones. The hunks are
// `-U0`: with oldLines 0, oldStart is the base line the insertion follows; with newLines 0, newStart is
// the head line the deletion follows.
export function mergeLines(headText: string | undefined, baseText: string | undefined, hunks: Hunk[]): ReaderLine[] {
  if (headText === undefined) {
    const removed = baseText !== undefined ? splitLines(baseText) : hunks.flatMap((h) => h.removed);
    return removed.map((text, i) => ({ n: null, o: i + 1, s: "del", text }));
  }
  const head = splitLines(headText);
  if (baseText === undefined) return head.map((text, i) => ({ n: i + 1, o: null, s: "add", text }));
  const lines: ReaderLine[] = [];
  let n = 1;
  let o = 1;
  const sameUpTo = (last: number) => {
    for (; n <= last && n <= head.length; n++, o++) lines.push({ n, o, s: "same", text: head[n - 1] });
  };
  for (const h of hunks) {
    sameUpTo(h.newLines === 0 ? h.newStart : h.newStart - 1);
    for (const text of h.removed) lines.push({ n: null, o: o++, s: "del", text });
    for (let i = 0; i < h.newLines; i++, n++) lines.push({ n, o: null, s: "add", text: head[n - 1] });
  }
  sameUpTo(head.length);
  return lines;
}

// Inclusive index ranges of `lines` to hide: everything but changed lines with three lines of context
// either side and the lines whose head number is in `keepLines`.
export function foldGaps(lines: ReaderLine[], keepLines: Iterable<number>): { from: number; to: number }[] {
  const keep = new Set(keepLines);
  const shown = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (line.s !== "same") for (let j = Math.max(0, i - CONTEXT); j <= Math.min(lines.length - 1, i + CONTEXT); j++) shown[j] = true;
    else if (line.n !== null && keep.has(line.n)) shown[i] = true;
  });
  const gaps: { from: number; to: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (shown[i]) continue;
    const from = i;
    while (i + 1 < lines.length && !shown[i + 1]) i++;
    gaps.push({ from, to: i });
  }
  return gaps;
}

const DECLARATION = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;

// Where each name is declared across the changed TS/JS files: first by path order, then lowest line.
export function findDefinitions(files: { path: string; text: string }[]): Record<string, { file: string; line: number }> {
  const defs: Record<string, { file: string; line: number }> = {};
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!isHighlighted(f.path)) continue;
    f.text.split("\n").forEach((text, i) => {
      const name = DECLARATION.exec(text)?.[1];
      if (name && !Object.hasOwn(defs, name)) defs[name] = { file: f.path, line: i + 1 };
    });
  }
  return defs;
}

export type ReaderFile = {
  path: string;
  status: string;
  lang: "ts" | "plain";
  binary?: true;
  lines: { n: number | null; o: number | null; s: "same" | "add" | "del"; h: string }[];
  gaps: { from: number; to: number }[];
};
export type ReaderStop = { file: string; line: number; why: string };
export type ReaderNote = { kind: string; file: string; line: number; text: string; rejected?: string };
export type Reader = {
  files: ReaderFile[];
  defs: Record<string, { file: string; line: number }>;
  stops: ReaderStop[];
  notes: ReaderNote[];
  scenarios: Scenario[];
};

export type ReaderInput = {
  files: { path: string; status: string; headText?: string; baseText?: string; hunks: Hunk[]; binary?: boolean }[];
  stops: ReaderStop[];
  notes: (ReaderNote & { scenario?: string })[];
  scenarios?: Scenario[];
};

// The embedded reader data. Head lines and del lines are highlighted as two separate texts (head and base),
// so a removed line that opens a comment or string cannot colour the head lines; the names that count as
// defined come from the head.
export function buildReader({ files, stops, notes, scenarios = [] }: ReaderInput): Reader {
  const defs = findDefinitions(files.flatMap((f) => (f.headText === undefined ? [] : [{ path: f.path, text: f.headText }])));
  const isDefined = (name: string) => Object.hasOwn(defs, name);
  const keptLines = (path: string) => [...stops, ...notes].filter((x) => x.file === path).map((x) => x.line);
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files: sorted.map((f) => {
      const lang = isHighlighted(f.path) ? "ts" : "plain";
      if (f.binary) return { path: f.path, status: f.status, lang, binary: true, lines: [], gaps: [] };
      const merged = mergeLines(f.headText, f.baseText, f.hunks);
      const headHtml = f.headText === undefined ? [] : highlightLines(f.headText, f.path, isDefined);
      const baseHtml = f.baseText === undefined ? [] : highlightLines(f.baseText, f.path, isDefined);
      // Without a base text (added file) there are no del lines; a deleted file's lines all come from the base.
      const htmlOf = (l: ReaderLine) => (l.s === "del" ? baseHtml[must(l.o, "base line") - 1] : headHtml[must(l.n, "head line") - 1]) ?? highlightLines(l.text, f.path, isDefined)[0];
      return {
        path: f.path,
        status: f.status,
        lang,
        lines: merged.map((l) => ({ n: l.n, o: l.o, s: l.s, h: htmlOf(l) })),
        gaps: foldGaps(merged, keptLines(f.path)),
      };
    }),
    defs,
    stops: stops.map(({ file, line, why }) => ({ file, line, why })),
    notes: notes.map(({ kind, file, line, text, rejected }) => ({ kind, file, line, text, ...(rejected !== undefined && { rejected }) })),
    scenarios: [...scenarios].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
}
