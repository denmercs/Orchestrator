import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";

// The git reads behind a Debrief (see CONTEXT.md, "Debrief renderer"). Read-only, run in the
// worktree; a ref or file git can't find is undefined, never a throw.

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

const tryGit = (cwd: string, args: string[]) => git(cwd, args).then((out) => out, () => undefined);

export type ChangedFile = { path: string; status: string }; // git status letter: A, M or D (renames are off)

export async function resolveCommit(cwd: string, ref: string) {
  return (await tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))?.trim() || undefined;
}

export async function mergeBase(cwd: string, base: string, head: string) {
  return (await tryGit(cwd, ["merge-base", base, head]))?.trim() || undefined;
}

export async function changedFiles(cwd: string, from: string, head: string): Promise<ChangedFile[]> {
  const out = await git(cwd, ["diff", "--name-status", "-z", "--no-renames", `${from}..${head}`, "--"]);
  const parts = out.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i]!, path: parts[i + 1]! });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// `head` itself when it names a branch, else the worktree's current branch, else "detached".
export async function headInfo(cwd: string, head: string) {
  const [sha = "", date = ""] = (await git(cwd, ["log", "-1", "--format=%H%n%cI", head, "--"])).trim().split("\n");
  const named = (await tryGit(cwd, ["rev-parse", "--verify", "--symbolic-full-name", head]))?.trim();
  const current = (await tryGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]))?.trim();
  const branch = named?.startsWith("refs/heads/") ? named.slice("refs/heads/".length) : current || "detached";
  return { sha, date, branch };
}

// The file's text at `ref`, undefined when `ref` has no such file.
export async function fileAt(cwd: string, ref: string, path: string): Promise<string | undefined> {
  return tryGit(cwd, ["show", `${ref}:${path}`]);
}

export const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])(\.{1,2}\/[^"'\n]*)\1/g;

// Source files at `head` (outside `exclude`) whose relative import specifier resolves to `file`:
// git grep narrows to files naming the stem, the specifier check keeps the real importers.
export async function importersAt(cwd: string, head: string, file: string, exclude: Set<string>): Promise<string[]> {
  const bare = file.replace(SOURCE_EXT, "");
  const stem = posix.basename(bare);
  const out = await tryGit(cwd, ["grep", "-l", "-F", "-e", stem, head, "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs"]);
  const paths = (out ?? "")
    .split("\n")
    .map((line) => (line.startsWith(`${head}:`) ? line.slice(head.length + 1) : ""))
    .filter((path) => path && path !== file && !exclude.has(path));
  const importing = await Promise.all(
    paths.map(async (path) => {
      const text = (await fileAt(cwd, head, path)) ?? "";
      return [...text.matchAll(SPECIFIER)].some((m) => {
        const target = posix.join(posix.dirname(path), m[2]!).replace(SOURCE_EXT, "");
        return target === bare || (posix.basename(bare) === "index" && target === posix.dirname(bare));
      });
    }),
  );
  return paths.filter((_, i) => importing[i]).sort();
}

export async function lineCountAt(cwd: string, head: string, file: string) {
  const text = await tryGit(cwd, ["show", `${head}:${file}`]);
  if (text === undefined) return undefined;
  return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

// `git diff base...head`: what head changed since its merge base with base. Undefined when git can't
// find that, e.g. a base with no shared history.
export async function diffSince(cwd: string, base: string, head: string) {
  return tryGit(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", `${base}...${head}`, "--"]);
}

export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; removed: string[] };

// One file's `-U0` hunks between two commits; a count left out of `@@ -a[,b] +c[,d] @@` means 1.
export async function diffHunks(cwd: string, from: string, head: string, path: string): Promise<Hunk[]> {
  const out = await git(cwd, ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", `${from}..${head}`, "--", path]);
  const hunks: Hunk[] = [];
  let inHunk = false;
  for (const line of out.split("\n")) {
    // A type change prints two file diffs; the "--- a/x" header of the second is not a removed line.
    if (line.startsWith("diff --git")) inHunk = false;
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      inHunk = true;
      hunks.push({ oldStart: +m[1]!, oldLines: m[2] === undefined ? 1 : +m[2], newStart: +m[3]!, newLines: m[4] === undefined ? 1 : +m[4], removed: [] });
    } else if (inHunk && line.startsWith("-")) hunks[hunks.length - 1]!.removed.push(line.slice(1));
  }
  return hunks;
}
