// Turns V8 script coverage into hits on repo functions. Plain ESM: the Playwright shim and the app-server preload import it.
import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// "http://localhost:4173/price.js" -> "price.js" when that file is in the repo (how Vite dev and static servers serve it);
// a `file:` URL under the root gives its root-relative path.
const repoFile = (url, root) => {
  let path;
  if (/^https?:/.test(url)) {
    path = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, "");
    if (!path || path.includes("..") || !existsSync(join(root, path))) return undefined;
  } else if (url.startsWith("file:")) {
    let local;
    try {
      local = fileURLToPath(url);
    } catch {
      return undefined;
    }
    path = relative(root, local).replaceAll("\\", "/");
    if (!path || path.startsWith("..") || !existsSync(join(root, path))) return undefined;
  } else return undefined;
  return path.includes("node_modules/") ? undefined : path;
};

// A map source (already resolved against the map's URL) -> repo-relative path, or undefined outside the repo / in node_modules.
const repoSource = (url, root) => {
  if (url.startsWith("webpack://")) {
    const path = decodeURIComponent(url.replace(/^webpack:\/\/[^/]*\//, "")).replace(/^\.\//, "");
    return path && !path.includes("..") && !path.includes("node_modules/") && existsSync(join(root, path)) ? path : undefined;
  }
  return repoFile(url, root);
};

// Per-source facts reused across calls (the same script is folded after every test): its source-map reference and its line-start offsets.
const facts = new Map();
const factsOf = (source) => {
  let got = facts.get(source);
  if (!got) {
    const starts = [0];
    for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) starts.push(at + 1);
    got = { ref: /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(source)?.[1], starts };
    if (facts.size >= 16) facts.delete(facts.keys().next().value);
    facts.set(source, got);
  }
  return got;
};

// The payload of a script's source map (loaded by the caller, or inlined as a `data:` URL) and the URL its `sources` resolve against.
const mapOf = (script, sourceMapOf) => {
  const ref = factsOf(script.source ?? "").ref;
  try {
    const loaded = sourceMapOf?.(script);
    if (loaded) return { payload: typeof loaded === "string" ? JSON.parse(loaded) : loaded, base: ref && !ref.startsWith("data:") ? new URL(ref, script.url).href : script.url };
    if (ref?.startsWith("data:")) {
      const comma = ref.indexOf(",");
      const body = ref.slice(comma + 1);
      const text = /;base64/.test(ref.slice(0, comma)) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
      return { payload: JSON.parse(text), base: script.url };
    }
  } catch {}
  return undefined;
};

// Original `file:line` (1-based) of each called function's start in a mapped script; sources outside the repo are dropped.
function mappedLines(script, { payload, base }, root) {
  const source = script.source ?? "";
  const map = new SourceMap(payload);
  const prefix = payload.sourceRoot ? payload.sourceRoot.replace(/\/?$/, "/") : "";
  const lines = [];
  for (const fn of script.functions) {
    const { startOffset, endOffset, count } = fn.ranges[0];
    if (count <= 0) continue;
    if (!fn.functionName && startOffset === 0 && endOffset >= source.length) continue; // the script's own top level
    const before = source.slice(0, startOffset).split("\n");
    const entry = map.findEntry(before.length - 1, before.at(-1).length);
    if (!entry?.originalSource) continue;
    let url;
    try {
      url = new URL(prefix + entry.originalSource, base).href;
    } catch {
      continue;
    }
    const file = repoSource(url, root);
    if (file) lines.push(`${file}:${entry.originalLine + 1}`);
  }
  return lines;
}

// Original `file:start-end` line spans (1-based, inclusive) of the never-run blocks inside functions that did run:
// each `ranges[i]` with i > 0 and count 0, in a function whose `ranges[0].count > 0`. Same map and repo-file rules as `mappedLines`;
// with no map the lines are counted in `script.source`. A span whose block starts after code on its first line, or ends before code
// on its last line, carries `@s` / `@e` / `@se`: that edge line ran partly, so it is half tested, not untested. For a mapped script
// the flags are worked out on the original source, so a transform that reformats code does not change them.
export function blocksOf(scripts, { root, sourceMapOf }) {
  const spans = new Set();
  for (const script of scripts) {
    const source = script.source ?? "";
    const map = mapOf(script, sourceMapOf);
    const sourceMap = map && new SourceMap(map.payload);
    const originals = new Map();
    const prefix = map?.payload.sourceRoot ? map.payload.sourceRoot.replace(/\/?$/, "/") : "";
    const plainFile = map ? undefined : repoFile(script.url, root);
    const originalLines = (file, name) => {
      let lines = originals.get(file);
      if (!lines) {
        const content = map.payload.sourcesContent?.[map.payload.sources.indexOf(name)];
        try {
          lines = (typeof content === "string" ? content : readFileSync(join(root, file), "utf8")).split(/\r?\n/);
        } catch {
          lines = [];
        }
        originals.set(file, lines);
      }
      return lines;
    };
    if (!map && !plainFile) continue;
    // An offset's 0-based line is found by binary search in the cached line starts.
    const { starts } = factsOf(source);
    const lineOf = (offset) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    const lineEnd = (line) => (line + 1 < starts.length ? starts[line + 1] - 1 : source.length);
    for (const fn of script.functions) {
      if (fn.ranges[0].count <= 0) continue;
      for (const { startOffset, endOffset, count } of fn.ranges.slice(1)) {
        if (count !== 0 || endOffset <= startOffset) continue;
        const startLine = lineOf(startOffset);
        const endLine = lineOf(endOffset - 1);
        const flags = (source.slice(starts[startLine], startOffset).trim() === "" ? "" : "s") + (source.slice(endOffset, lineEnd(endLine)).trim() === "" ? "" : "e");
        // `~line:col-line` (original start, and original end line) is the block's identity; the flags are not part of it. Two blocks on one line, such as the arms
        // of a ternary, start at different columns, so they never share a key. The end column is left out: a transform's source map is
        // token-grained and moves it, while a block's start is a token start in every map. One block gets one key in every runner.
        const tailOf = (a, b, f = flags) => `${f ? `@${f}` : ""}~${a.line + 1}:${a.column}-${b.line + 1}`;
        if (!sourceMap) {
          const tail = tailOf({ line: startLine, column: startOffset - starts[startLine] }, { line: endLine, column: endOffset - 1 - starts[endLine] });
          spans.add(`${plainFile}:${startLine + 1}-${endLine + 1}${tail}`);
          continue;
        }
        const start = sourceMap.findEntry(startLine, startOffset - starts[startLine]);
        const end = sourceMap.findEntry(endLine, endOffset - 1 - starts[endLine]);
        if (!start?.originalSource || !end) continue;
        let url;
        try {
          url = new URL(prefix + start.originalSource, map.base).href;
        } catch {
          continue;
        }
        const file = repoSource(url, root);
        if (!file) continue;
        // The entry is token-grained: a coarse map's entry may sit before the offset, so a column is moved by the generated distance from the entry.
        // An entry on an earlier generated line (the block's line has no mapping of its own) cannot say what is beside that edge in the original,
        // and neither can a line the original can't supply: that edge keeps the flag worked out on the generated text.
        const original = originalLines(file, start.originalSource);
        const edgeFlag = (entry, line, offset, side) => {
          const text = original[entry.originalLine];
          if (text === undefined || entry.generatedLine !== line) return flags.includes(side);
          const column = entry.originalColumn + offset - (starts[line] + entry.generatedColumn);
          return (side === "s" ? text.slice(0, column) : text.slice(column)).trim() !== "";
        };
        const sFlag = edgeFlag(start, startLine, startOffset, "s");
        const eFlag = edgeFlag(end, endLine, endOffset, "e");
        const tail = tailOf({ line: start.originalLine, column: start.originalColumn }, { line: end.originalLine, column: end.originalColumn }, (sFlag ? "s" : "") + (eFlag ? "e" : ""));
        spans.add(`${file}:${start.originalLine + 1}-${Math.max(start.originalLine, end.originalLine) + 1}${tail}`);
      }
    }
  }
  return [...spans].sort();
}

// `scripts` are V8 entries ({ url, source?, functions: [{ functionName, ranges }] }). A script with a source map (`sourceMapOf(script)`
// or an inline `data:` map) gives `lines` (`file:line` of each called function's original start); the map wins over the URL path.
// Any other repo script names each called, named function `file#name` in `functions`.
export function hitsOf(scripts, { root, sourceMapOf }) {
  const functions = new Set();
  const lines = new Set();
  for (const script of scripts) {
    const map = mapOf(script, sourceMapOf);
    if (map) {
      for (const line of mappedLines(script, map, root)) lines.add(line);
      continue;
    }
    const file = repoFile(script.url, root);
    if (!file) continue;
    for (const fn of script.functions) if (fn.functionName && fn.ranges[0].count > 0) functions.add(`${file}#${fn.functionName}`);
  }
  return { functions: [...functions].sort(), lines: [...lines].sort(), blocks: blocksOf(scripts, { root, sourceMapOf }) };
}

// `blocksOf` for a raw `Profiler.takePreciseCoverage` result, which carries no sources: fetches the source of each script that has
// an unrun block inside a function that ran (`getSource(scriptId)`, the caller caches), then folds them. Scripts outside the repo are skipped.
export async function blocksFromCoverage(result, { root, getSource }) {
  const scripts = [];
  for (const script of result) {
    if (!script.url || script.url.startsWith("node:") || script.url.includes("node_modules")) continue;
    const hasUnrun = script.functions.some((fn) => fn.ranges[0].count > 0 && fn.ranges.some((range, i) => i > 0 && range.count === 0));
    if (hasUnrun) scripts.push({ ...script, source: await getSource(script.scriptId) });
  }
  return blocksOf(scripts, { root });
}
