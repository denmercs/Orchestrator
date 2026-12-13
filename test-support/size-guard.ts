import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LIMIT = 1000;
export const SLACK = 50;

const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];
const EXCLUDED_PREFIXES = ["node_modules/", "web/vendor/", "test-orchestrator/fixtures/"];
const MARKER_LINES = 5;
const MARKER = /^\s*\/\/\s*size-ceiling:(.*)$/;
const MARKER_TEXT = "// size-ceiling: N";

/** Lines in a text after CRLF becomes LF; a final newline adds no line (same as `awk 'END{print NR}'`). */
export function countLines(text: string): number {
  if (text === "") return 0;
  const lf = text.replace(/\r\n/g, "\n");
  const lines = lf.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

/** Whether a git-style path (forward slashes) is a source file the guard counts. */
export function isGuarded(path: string): boolean {
  if (!EXTENSIONS.some((ext) => path.endsWith(ext))) return false;
  return !EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix) || path.includes(`/${prefix}`));
}

/** Index of the marker line within the first lines of a text, or -1. */
function markerIndex(lines: string[]): number {
  return lines.slice(0, MARKER_LINES).findIndex((line) => MARKER.test(line));
}

/** Finds the marker once: its line index and ceiling, or null if there is none. Throws if N is not a whole number. */
function parseMarker(lines: string[]): { index: number; ceiling: number } | null {
  const index = markerIndex(lines);
  if (index === -1) return null;
  const value = (MARKER.exec(lines[index]) as RegExpExecArray)[1].trim();
  if (!/^\d+$/.test(value)) throw new Error(`size-ceiling marker "${value}" is not a whole number`);
  return { index, ceiling: Number(value) };
}

/** The ceiling from a `// size-ceiling: N` marker in the first 5 lines: null if there is none, an error if N is not a whole number. */
export function readCeiling(text: string): number | null {
  return parseMarker(text.replace(/\r\n/g, "\n").split("\n"))?.ceiling ?? null;
}

export interface SizedFile {
  path: string;
  /** Lines counted, without the marker line. */
  lines: number;
  /** The ceiling from the file's marker, or null if it has none. */
  ceiling: number | null;
  /** Set when the file has a marker that cannot be read. */
  ceilingError?: string;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** One message per problem, sorted by path. An empty list means the guard passes. */
export function checkSizes(files: SizedFile[]): string[] {
  const problems: { path: string; message: string }[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });
  for (const { path, lines, ceiling, ceilingError } of files) {
    if (ceilingError !== undefined) {
      add(path, `${path} has a size-ceiling marker that cannot be read (${ceilingError}): write it as "${MARKER_TEXT}".`);
    } else if (ceiling === null) {
      if (lines > LIMIT) add(path, `${path} has ${fmt(lines)} lines (limit ${fmt(LIMIT)}). Split it before merging.`);
    } else if (lines <= LIMIT) {
      add(path, `${path} has ${fmt(lines)} lines, at or under the limit of ${fmt(LIMIT)}: remove its ${MARKER_TEXT} marker.`);
    } else if (lines > ceiling) {
      add(path, `${path} has ${fmt(lines)} lines (ceiling ${fmt(ceiling)}). Split it, or raise its ${MARKER_TEXT} marker and say why in the PR body.`);
    } else if (ceiling - lines >= SLACK) {
      add(path, `${path} has ${fmt(lines)} lines, ${fmt(ceiling - lines)} under its ceiling ${fmt(ceiling)}: lower its ${MARKER_TEXT} marker to ${fmt(lines)}.`);
    }
  }
  return problems.sort((a, b) => a.path.localeCompare(b.path)).map((p) => p.message);
}

/** Sizes a text. The marker line is left out of the count, so a ceiling keeps its number. */
export function sizeText(path: string, text: string): SizedFile {
  const lf = text.replace(/\r\n/g, "\n").split("\n");
  let marker: { index: number; ceiling: number } | null = null;
  let ceilingError: string | undefined;
  try {
    marker = parseMarker(lf);
  } catch (error) {
    ceilingError = (error as Error).message;
  }
  const index = marker?.index ?? (ceilingError === undefined ? -1 : markerIndex(lf));
  const lines = countLines(index === -1 ? text : lf.filter((_, i) => i !== index).join("\n"));
  return ceilingError === undefined ? { path, lines, ceiling: marker?.ceiling ?? null } : { path, lines, ceiling: null, ceilingError };
}

/** Guarded files in the repo (tracked, plus untracked and not ignored) with their sizes. Files missing from disk (deleted but still in the index) are skipped. */
export function listRepoFiles(root: string): SizedFile[] {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const paths = [...new Set(out.split("\0").filter(Boolean))].filter(isGuarded);
  return paths
    .filter((path) => existsSync(join(root, path)))
    .map((path) => sizeText(path, readFileSync(join(root, path), "utf8")));
}
