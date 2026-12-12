import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LIMIT = 1000;
export const SLACK = 50;

const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];
const EXCLUDED_PREFIXES = ["node_modules/", "web/vendor/", "test-orchestrator/fixtures/"];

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

export interface SizedFile {
  path: string;
  lines: number;
}

export const ALLOWLIST_PATH = "test-support/size-allowlist.json";
const fmt = (n: number) => n.toLocaleString("en-US");

/** One message per problem, sorted by path. An empty list means the guard passes. */
export function checkSizes(files: SizedFile[], allowlist: Record<string, number>): string[] {
  const problems: { path: string; message: string }[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });
  const seen = new Set<string>();
  for (const { path, lines } of files) {
    seen.add(path);
    const ceiling = allowlist[path];
    if (ceiling === undefined) {
      if (lines > LIMIT) add(path, `${path} has ${fmt(lines)} lines (limit ${fmt(LIMIT)}). Split it before merging.`);
    } else if (lines <= LIMIT) {
      add(path, `${path} has ${fmt(lines)} lines, at or under the limit of ${fmt(LIMIT)}: remove its entry from ${ALLOWLIST_PATH}.`);
    } else if (lines > ceiling) {
      add(path, `${path} has ${fmt(lines)} lines (ceiling ${fmt(ceiling)}). Split it, or raise its ceiling in ${ALLOWLIST_PATH} and say why in the PR body.`);
    } else if (ceiling - lines >= SLACK) {
      add(path, `${path} has ${fmt(lines)} lines, ${fmt(ceiling - lines)} under its ceiling ${fmt(ceiling)}: lower its ceiling to ${fmt(lines)}.`);
    }
  }
  for (const path of Object.keys(allowlist)) {
    if (!seen.has(path)) add(path, `${path} no longer exists: remove its entry from ${ALLOWLIST_PATH}.`);
  }
  return problems.sort((a, b) => a.path.localeCompare(b.path)).map((p) => p.message);
}

/** Guarded files in the repo (tracked, plus untracked and not ignored) with their line counts. A listed file missing from disk is gone. */
export function listRepoFiles(root: string): SizedFile[] {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const paths = [...new Set(out.split("\0").filter(Boolean))].filter(isGuarded);
  return paths
    .filter((path) => existsSync(join(root, path)))
    .map((path) => ({ path, lines: countLines(readFileSync(join(root, path), "utf8")) }));
}
