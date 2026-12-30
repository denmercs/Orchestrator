import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { must } from "../shared/must";
import { planPaths } from "./plan-paths";
import { fileAt, importersAt, SOURCE_EXT, type ChangedFile } from "./debrief-git";

// The Drift section's rows (see CONTEXT.md, "Debrief renderer"): what the diff touched beyond the
// story. Each row is a list of items; an empty list renders as "none".

export type DriftItem = { file: string; detail: string };
export type DriftRow = DriftItem[];
export type DriftReport = { dependencies: DriftRow; shared: DriftRow; interface: DriftRow; scope: DriftRow | "unknown" };

const DEP_KINDS = ["dependencies", "devDependencies", "peerDependencies"];

const depNames = (text: string | undefined, kind: string): string[] => {
  if (text === undefined) return [];
  try {
    const section = (JSON.parse(text) as Record<string, unknown> | null)?.[kind];
    return section && typeof section === "object" ? Object.keys(section) : [];
  } catch {
    return [];
  }
};

async function newDependencies(cwd: string, from: string, head: string, files: ChangedFile[]): Promise<DriftRow> {
  const items: DriftRow = [];
  for (const { path } of files.filter((f) => f.path === "package.json" || f.path.endsWith("/package.json"))) {
    const [before, after] = [await fileAt(cwd, from, path), await fileAt(cwd, head, path)];
    for (const kind of DEP_KINDS) {
      const known = new Set(depNames(before, kind));
      for (const name of depNames(after, kind)) if (!known.has(name)) items.push({ file: path, detail: `${name} (${kind})` });
    }
  }
  return items;
}

const inSharedDir = (path: string) => path.split("/").slice(0, -1).includes("shared");

// A changed file under a `shared` directory, or one an untouched file imports.
async function sharedModules(cwd: string, head: string, files: ChangedFile[]): Promise<DriftRow> {
  const changed = new Set(files.map((f) => f.path));
  const items: DriftRow = [];
  for (const { path, status } of files) {
    const importers = status === "D" ? [] : await importersAt(cwd, head, path, changed);
    if (importers.length) items.push({ file: path, detail: `imported by ${importers.join(", ")}` });
    else if (inSharedDir(path)) items.push({ file: path, detail: "in a shared folder" });
  }
  return items;
}

const EXPORT_DECL = /^export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:(?:const\s+enum|const|let|var|class|type|interface|enum)\s+|function(?:\s*\*\s*|\s+))([\w$]+)/gm;
const EXPORT_LIST = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
const EXPORT_DEFAULT = /^export\s+default\b/m;

// Names a module exports; `export { a as b }` exports `b`, `export *` names nothing, and
// `export default class Foo` reads only as `default`.
const exportNames = (text: string | undefined): Set<string> => {
  const names = new Set<string>();
  if (text === undefined) return names;
  for (const m of text.matchAll(EXPORT_DECL)) names.add(m[1]);
  for (const m of text.matchAll(EXPORT_LIST)) {
    for (const part of m[1].split(",")) {
      const name = must(part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop(), "export name").trim();
      if (name) names.add(name);
    }
  }
  if (EXPORT_DEFAULT.test(text)) names.add("default");
  return names;
};

// Dotted key paths of every object in the JSON; arrays are not walked.
const keyPaths = (text: string | undefined): Set<string> => {
  const paths = new Set<string>();
  const walk = (value: unknown, prefix: string) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      paths.add(prefix + key);
      walk(child, `${prefix}${key}.`);
    }
  };
  try {
    if (text !== undefined) walk(JSON.parse(text), "");
  } catch {
    // Unparseable JSON names no keys.
  }
  return paths;
};

const NOT_CONFIG = new Set(["package.json", "package-lock.json"]);
const isConfigJson = (path: string) => path.endsWith(".json") && !NOT_CONFIG.has(posix.basename(path));
const only = (a: Set<string>, b: Set<string>) => [...a].filter((name) => !b.has(name)).sort();

// Export names added or removed in changed source files, and new key paths in changed .json files.
async function publicInterface(cwd: string, from: string, head: string, files: ChangedFile[]): Promise<DriftRow> {
  const items: DriftRow = [];
  for (const { path } of files) {
    const [before, after] = [await fileAt(cwd, from, path), await fileAt(cwd, head, path)];
    if (SOURCE_EXT.test(path)) {
      const [was, now] = [exportNames(before), exportNames(after)];
      const [added, removed] = [only(now, was), only(was, now)];
      if (added.length) items.push({ file: path, detail: `added ${added.join(", ")}` });
      if (removed.length) items.push({ file: path, detail: `removed ${removed.join(", ")}` });
    } else if (isConfigJson(path)) {
      const keys = only(keyPaths(after), keyPaths(before));
      if (keys.length) items.push({ file: path, detail: `new keys ${keys.join(", ")}` });
    }
  }
  return items;
}

// A plan path covers a changed file exactly or as a folder prefix (`server/` or `server`).
const covers = (planPath: string, file: string) => {
  const dir = planPath.replace(/\/+$/, "");
  return file === dir || file.startsWith(`${dir}/`);
};

// Changed files the story's `## Plan` doesn't name; "unknown" when there is no state file or the plan names no paths.
async function outsideScope(cwd: string, files: ChangedFile[]): Promise<DriftRow | "unknown"> {
  const state = await readFile(join(cwd, ".harness", "state.md"), "utf8").catch(() => undefined);
  const plan = state === undefined ? undefined : /^## Plan\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(state)?.[1];
  const named = plan === undefined ? [] : planPaths(plan).map((p) => p.path);
  if (!named.length) return "unknown";
  return files.filter((f) => !named.some((p) => covers(p, f.path))).map((f) => ({ file: f.path, detail: "not named in the plan" }));
}

// `from` is the merge base, undefined when base and head share no history (nothing to compare).
export async function driftReport(cwd: string, from: string | undefined, head: string, files: ChangedFile[]): Promise<DriftReport> {
  return { dependencies: from ? await newDependencies(cwd, from, head, files) : [], shared: await sharedModules(cwd, head, files), interface: from ? await publicInterface(cwd, from, head, files) : [], scope: await outsideScope(cwd, files) };
}
