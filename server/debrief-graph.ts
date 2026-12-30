// The See it run graph (see CONTEXT.md, "Debrief renderer"). Pure: no git and no files, only text in and data out.
// findFunctions scans TS/JS with the same rules as the highlighter: strings, comments and templates are skipped,
// and regex literals are not recognised.

import { must } from "../shared/must";
import type { Scenario } from "./debrief-coverage";
import { type Hunk, SOURCE_EXT } from "./debrief-git";
import { highlightLines } from "./debrief-highlight";
import { findDefinitions, mergeLines } from "./debrief-reader";

export type FuncRange = { name: string; start: number; end: number };

const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "super", "await"]);

// The text with the inside of every string, comment and template blanked, same length, newlines kept.
function mask(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    let end = i + 1;
    if (ch === "/" && next === "/") {
      end = text.indexOf("\n", i);
      if (end < 0) end = text.length;
      blank(i, end);
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      end = close < 0 ? text.length : close + 2;
      blank(i, end);
    } else if (ch === '"' || ch === "'" || ch === "`") {
      while (end < text.length && text[end] !== ch) {
        if (text[end] === "\\") end++;
        else if (ch !== "`" && text[end] === "\n") break;
        end++;
      }
      end = Math.min(end + (text[end] === ch ? 1 : 0), text.length);
      blank(i, end);
    }
    i = end;
  }
  return out.join("");
}

// Index of the bracket that closes the one at `open`, or -1.
function closeOf(masked: string, open: number): number {
  const opener = masked[open];
  const closer = opener === "(" ? ")" : "}";
  let depth = 0;
  for (let k = open; k < masked.length; k++) {
    if (masked[k] === opener) depth++;
    else if (masked[k] === closer && --depth === 0) return k;
  }
  return -1;
}

export function findFunctions(text: string): FuncRange[] {
  const masked = mask(text);
  const lineAt = (index: number) => masked.slice(0, index).split("\n").length;
  const found: FuncRange[] = [];
  const add = (name: string, declAt: number, bodyFrom: number) => {
    // The body starts at the first `{` after the parameter list; an arrow with an expression body ends at its `;`.
    const brace = masked.slice(bodyFrom).search(/[{;]/);
    if (brace < 0) return;
    const at = bodyFrom + brace;
    if (masked[at] === ";") {
      if (masked.slice(bodyFrom, at).includes("=>")) found.push({ name, start: lineAt(declAt), end: lineAt(at) });
      return;
    }
    const close = closeOf(masked, at);
    if (close >= 0) found.push({ name, start: lineAt(declAt), end: lineAt(close) });
  };
  const afterParams = (open: number) => {
    const close = closeOf(masked, open);
    return close < 0 ? -1 : close + 1;
  };

  for (const m of masked.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\s*\(/g)) {
    const from = afterParams(m.index + m[0].length - 1);
    if (from >= 0) add(m[1], m.index, from);
  }
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b[^(]*\(|\()/g)) {
    const from = afterParams(m.index + m[0].length - 1);
    if (from < 0) continue;
    // A parenthesised value that is not followed by `=>` is not an arrow function.
    if (!/^\s*(?::[^={;]+)?=>/.test(masked.slice(from)) && !/function/.test(m[0])) continue;
    add(m[1], m.index, from);
  }
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/g)) {
    add(m[1], m.index, m.index + m[0].length);
  }
  const method = /^[ \t]*(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\s*\(/gm;
  for (const m of masked.matchAll(method)) {
    if (NOT_METHODS.has(m[1])) continue;
    const from = afterParams(m.index + m[0].length - 1);
    // A method has `{` right after its parameters (and return type); a call statement does not.
    if (from >= 0 && /^\s*(?::[^{;=]+)?\{/.test(masked.slice(from))) add(m[1], m.index + m[0].search(/\S/), from);
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end);
}

export type GraphFile = { path: string; headText: string; baseText?: string; hunks: Hunk[]; status: string };
// A function box is `<path>#<name>`; a branch box is `<path>:<line>`. A branch covers its first arm (`start..end`).
export type Box = { id: string; kind: "function" | "branch"; name: string; path: string; start: number; end: number; changed: number };

export const MAX_BOXES = 10;

const TEST_FILE = /\.(?:test|spec)\./;
const IF_OR_SWITCH = /^\s*(?:\}\s*)?(?:else\s+)?(if|switch)\s*\(/;
// A `?` that is not `?.`, `??` or an optional `?:`, with a `:` later on the line.
const TERNARY = /(?<!\?)\?(?![.?:])[^:]*:/;

// The `if`, `switch` and ternary boxes inside one function, in line order.
// A line inside a nested function belongs to that function, so it is skipped here.
function branchesOf(masked: string, lineStarts: number[], path: string, func: FuncRange, nested: FuncRange[], changedAt: (line: number) => number): Box[] {
  const lines = masked.split("\n");
  const out: Box[] = [];
  for (let line = func.start; line <= func.end; line++) {
    if (nested.some((n) => n.start <= line && line <= n.end)) continue;
    const text = lines[line - 1] ?? "";
    const keyword = IF_OR_SWITCH.exec(text)?.[1];
    if (!keyword && !TERNARY.test(text)) continue;
    let end = line;
    if (keyword) {
      // The arm runs to the brace that closes the block opened after the condition; no brace means a one-line arm.
      const open = masked.indexOf("(", lineStarts[line - 1] + text.indexOf(keyword));
      const condEnd = open < 0 ? -1 : closeOf(masked, open);
      const brace = condEnd < 0 ? -1 : masked.slice(condEnd + 1).search(/\S/);
      if (brace >= 0 && masked[condEnd + 1 + brace] === "{") {
        const close = closeOf(masked, condEnd + 1 + brace);
        if (close >= 0) end = masked.slice(0, close).split("\n").length;
      }
    }
    out.push({ id: `${path}:${line}`, kind: "branch", name: keyword ?? "?:", path, start: line, end, changed: changedAt(line) });
  }
  return out;
}

// The boxes to draw: changed functions ranked by changed lines, each followed by its branches, capped at MAX_BOXES.
export function pickBoxes(files: GraphFile[]): { boxes: Box[]; problems: string[] } {
  const ranked: { func: Box; branches: Box[] }[] = [];
  for (const file of files) {
    if (file.status === "D" || !SOURCE_EXT.test(file.path) || TEST_FILE.test(file.path)) continue;
    const changed = new Set<number>();
    if (file.status === "A") for (let line = 1; line <= file.headText.split("\n").length; line++) changed.add(line);
    else for (const h of file.hunks) for (let line = h.newStart; line < h.newStart + h.newLines; line++) changed.add(line);
    const countIn = (from: number, to: number) => {
      let n = 0;
      for (let line = from; line <= to; line++) if (changed.has(line)) n++;
      return n;
    };
    const masked = mask(file.headText);
    const lineStarts = [0];
    for (let k = 0; k < masked.length; k++) if (masked[k] === "\n") lineStarts.push(k + 1);
    const funcs = findFunctions(file.headText);
    for (const func of funcs) {
      const count = countIn(func.start, func.end);
      if (count === 0) continue;
      const box: Box = { id: `${file.path}#${func.name}`, kind: "function", name: func.name, path: file.path, start: func.start, end: func.end, changed: count };
      const nested = funcs.filter((n) => n !== func && func.start <= n.start && n.end <= func.end);
      const branches = branchesOf(masked, lineStarts, file.path, func, nested, (line) => countIn(line, line));
      ranked.push({ func: box, branches });
    }
  }
  ranked.sort((a, b) => b.func.changed - a.func.changed || (a.func.path < b.func.path ? -1 : a.func.path > b.func.path ? 1 : 0) || a.func.start - b.func.start);
  // Same-named functions in one file share an id; the first in rank order keeps it.
  const seen = new Set<string>();
  const all = ranked.filter((r) => !seen.has(r.func.id) && !!seen.add(r.func.id)).flatMap((r) => [r.func, ...r.branches]);
  const boxes = all.slice(0, MAX_BOXES);
  const problems = all.length > boxes.length ? [`graph: ${all.length} boxes found, kept ${MAX_BOXES}`] : [];
  return { boxes, problems };
}

// `call` is drawn solid; `contains` runs from a function to one of its branch boxes and is drawn dashed.
export type Edge = { from: string; to: string; kind: "call" | "contains" };

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// A call edge A→B when `B(` appears in A's body outside strings and comments, plus function→branch containment edges.
export function graphEdges(boxes: Box[], files: GraphFile[]): Edge[] {
  const maskedLines = new Map<string, string[]>();
  for (const file of files) maskedLines.set(file.path, mask(file.headText).split("\n"));
  const functions = boxes.filter((box) => box.kind === "function");
  const edges: Edge[] = [];
  for (const a of functions) {
    const body = (maskedLines.get(a.path) ?? []).slice(a.start - 1, a.end).join("\n");
    for (const b of functions) {
      if (a.id === b.id) continue;
      if (new RegExp(`(?<![\\w$])${b.name.replace(/\$/g, "\\$")}\\s*\\(`).test(body)) edges.push({ from: a.id, to: b.id, kind: "call" });
    }
  }
  for (const box of boxes) {
    if (box.kind !== "branch") continue;
    const owner = functions.find((f) => f.path === box.path && f.start <= box.start && box.end <= f.end);
    if (owner) edges.push({ from: owner.id, to: box.id, kind: "contains" });
  }
  return edges.sort((x, y) => byText(x.from, y.from) || byText(x.to, y.to));
}

export const BOX_WIDTH = 160;
export const BOX_HEIGHT = 44;
export const GAP_X = 32;
export const GAP_Y = 56;

export type PlacedBox = Box & { layer: number; x: number; y: number; width: number; height: number };
export type Layout = { boxes: PlacedBox[]; width: number; height: number };

// Layer = longest path from the roots; a back edge found by DFS over sorted ids is ignored, so cycles settle.
// Within a layer boxes keep pick order. Fixed sizes and gaps, integer coordinates, nothing random.
export function layoutGraph(boxes: Box[], edges: Edge[]): Layout {
  const ids = boxes.map((box) => box.id).sort(byText);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const hasIn = new Set<string>();
  for (const edge of edges) {
    if (!out.has(edge.from) || !out.has(edge.to)) continue;
    must(out.get(edge.from), "edge source").push(edge.to);
    hasIn.add(edge.to);
  }
  const forward = new Map<string, string[]>(ids.map((id) => [id, []]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    for (const to of [...must(out.get(id), "box")].sort(byText)) {
      if (state.get(to) === 1) continue;
      must(forward.get(id), "box").push(to);
      if (!state.has(to)) visit(to);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!hasIn.has(id) && !state.has(id)) visit(id);
  for (const id of ids) if (!state.has(id)) visit(id);

  const layers = new Map<string, number>(ids.map((id) => [id, 0]));
  const settle = (id: string, layer: number) => {
    if (layer <= must(layers.get(id), "layer")) return;
    layers.set(id, layer);
    for (const to of must(forward.get(id), "box")) settle(to, layer + 1);
  };
  for (const id of ids) for (const to of must(forward.get(id), "box")) settle(to, must(layers.get(id), "layer") + 1);

  const filled = new Map<number, number>();
  const placed = boxes.map((box): PlacedBox => {
    const layer = must(layers.get(box.id), "layer");
    const col = filled.get(layer) ?? 0;
    filled.set(layer, col + 1);
    return { ...box, layer, x: GAP_X + col * (BOX_WIDTH + GAP_X), y: GAP_Y / 2 + layer * (BOX_HEIGHT + GAP_Y), width: BOX_WIDTH, height: BOX_HEIGHT };
  });
  const cols = Math.max(0, ...filled.values());
  const rows = Math.max(0, ...layers.values()) + 1;
  return { boxes: placed, width: GAP_X + cols * (BOX_WIDTH + GAP_X), height: GAP_Y / 2 + rows * (BOX_HEIGHT + GAP_Y) - GAP_Y / 2 };
}

export type GraphBox = PlacedBox & {
  label: string;
  scenario?: string;
  isNew: boolean;
  // The same lines in base; absent when the box is new.
  base?: { start: number; end: number };
  headHtml: string;
  baseHtml?: string;
};
export type Graph = { boxes: GraphBox[]; edges: Edge[]; width: number; height: number; reached: Record<string, string[]> };

// The lines of a box that count as "ran": the body after the first line, or the line itself for a one-line box.
const bodyLines = (box: Box) => (box.end > box.start ? { from: box.start + 1, to: box.end } : { from: box.start, to: box.start });

export function buildGraph(
  files: GraphFile[],
  scenarios: Scenario[],
  noteBoxes: { id: string; label: string; scenario?: string }[] | undefined,
): { graph: Graph; problems: string[] } {
  const picked = pickBoxes(files);
  const problems = [...picked.problems];
  const edges = graphEdges(picked.boxes, files);
  const layout = layoutGraph(picked.boxes, edges);

  const notes = new Map<string, { label: string; scenario?: string }>();
  (noteBoxes ?? []).forEach((note, i) => {
    if (picked.boxes.some((box) => box.id === note.id)) notes.set(note.id, note);
    else problems.push(`boxes[${i}]: ${note.id} is not a box in this graph`);
  });

  const defs = findDefinitions(files.map((f) => ({ path: f.path, text: f.headText })));
  const isDefined = (name: string) => Object.hasOwn(defs, name);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const headHtml = new Map<string, string[]>();
  const baseHtml = new Map<string, string[]>();
  const merged = new Map<string, ReturnType<typeof mergeLines>>();
  const baseFuncs = new Map<string, FuncRange[]>();
  const peek = (cache: Map<string, string[]>, path: string, text: string, from: number, to: number) => {
    let lines = cache.get(path);
    if (!lines) {
      lines = highlightLines(text, path, isDefined);
      cache.set(path, lines);
    }
    return lines.slice(from - 1, to).join("\n");
  };
  const functionBase = (file: GraphFile, name: string) => {
    if (file.baseText === undefined) return undefined;
    let funcs = baseFuncs.get(file.path);
    if (!funcs) {
      funcs = findFunctions(file.baseText);
      baseFuncs.set(file.path, funcs);
    }
    const found = funcs.find((f) => f.name === name);
    return found && { start: found.start, end: found.end };
  };
  // A branch maps to base through the `same` rows: new when its first line was added or its function is new.
  const branchBase = (file: GraphFile, box: Box, owner: GraphBox | undefined) => {
    if (file.baseText === undefined || owner?.isNew) return undefined;
    let rows = merged.get(file.path);
    if (!rows) {
      rows = mergeLines(file.headText, file.baseText, file.hunks);
      merged.set(file.path, rows);
    }
    const first = rows.find((row) => row.n === box.start);
    if (first?.s !== "same" || first.o === null) return undefined;
    const last = rows.filter((row) => row.s === "same" && row.n !== null && row.n >= box.start && row.n <= box.end).pop();
    if (last?.o == null) return undefined;
    return { start: first.o, end: last.o };
  };

  const placed: GraphBox[] = [];
  for (const box of layout.boxes) {
    const file = must(byPath.get(box.path), "file");
    const note = notes.get(box.id);
    const fallback = box.kind === "function" ? box.name : `${box.name} L${box.start}`;
    const owner = box.kind === "branch" ? placed.find((p) => p.kind === "function" && p.path === box.path && p.start <= box.start && box.end <= p.end) : undefined;
    const base = box.kind === "function" ? functionBase(file, box.name) : branchBase(file, box, owner);
    placed.push({
      ...box,
      label: note?.label ?? fallback,
      ...(note?.scenario !== undefined && { scenario: note.scenario }),
      isNew: base === undefined,
      ...(base && { base }),
      headHtml: peek(headHtml, box.path, file.headText, box.start, box.end),
      ...(base && file.baseText !== undefined && { baseHtml: peek(baseHtml, box.path, file.baseText, base.start, base.end) }),
    });
  }

  const reached: Record<string, string[]> = {};
  for (const scenario of scenarios) {
    reached[scenario.name] = placed
      .filter((box) => {
        const ran = scenario.lines[box.path] ?? [];
        const { from, to } = bodyLines(box);
        return ran.some((line) => line >= from && line <= to);
      })
      .map((box) => box.id)
      .sort(byText);
  }
  return { graph: { boxes: placed, edges, width: layout.width, height: layout.height, reached }, problems };
}
