// Turns V8 script coverage into hits on repo functions. Plain ESM: the Playwright shim and the app-server preload import it.
import { existsSync } from "node:fs";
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

// The payload of a script's source map (loaded by the caller, or inlined as a `data:` URL) and the URL its `sources` resolve against.
const mapOf = (script, sourceMapOf) => {
  const ref = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(script.source ?? "")?.[1];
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
  return { functions: [...functions].sort(), lines: [...lines].sort() };
}
