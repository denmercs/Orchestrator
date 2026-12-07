import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Changed new-side line numbers (1-based, ascending) for one file. `removed` marks a file deleted or renamed away, under its old path. */
export type ChangedFile = { file: string; lines: number[]; removed?: true };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses `git diff -U0` text (with `a/` and `b/` prefixes) into changed new-side lines per file.
 * A rename reports the new path, and the old path as removed. A pure deletion inside a file reports the line
 * that now sits where the removed lines were, so the function around it counts as changed. A deleted file is
 * reported as removed under its old path. Binary files are skipped.
 */
export function parseDiff(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: ChangedFile | undefined;
  let oldPath = "";
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of text.split(/\r?\n/)) {
    // A hunk body can hold lines that look like headers ("--- x" is a removed "-- x"), so count its lines off first.
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === "\\") continue;
      if (mark === "-" && oldLeft > 0) { oldLeft--; continue; }
      if (mark === "+" && newLeft > 0) { newLeft--; continue; }
      oldLeft = newLeft = 0;
    }
    if (line.startsWith("diff --git ")) {
      current = undefined;
      oldPath = "";
    } else if (line.startsWith("rename from ")) {
      files.push({ file: line.slice("rename from ".length), lines: [], removed: true });
    } else if (line.startsWith("--- ")) {
      oldPath = line.slice(4).replace(/^a\//, "");
    } else if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      if (path === "/dev/null") {
        current = undefined;
        if (oldPath && oldPath !== "/dev/null") files.push({ file: oldPath, lines: [], removed: true });
      } else {
        current = { file: path.replace(/^b\//, ""), lines: [] };
        files.push(current);
      }
    } else if (current) {
      const hunk = HUNK.exec(line);
      if (!hunk) continue;
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      const start = Number(hunk[3]);
      if (newLeft === 0) current.lines.push(start + 1);
      else for (let i = 0; i < newLeft; i++) current.lines.push(start + i);
    }
  }
  return files;
}

const git = (root: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`)) : resolve(stdout),
    );
  });

/** An untracked file as a new-file diff with every line added; never touches the index. */
async function newFileDiff(root: string, file: string): Promise<string> {
  const text = await readFile(join(root, file), "utf8").catch(() => "");
  if (!text || text.includes("\0")) return "";
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return [`diff --git a/${file} b/${file}`, "--- /dev/null", `+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n") + "\n";
}

/**
 * Runs `git diff -U0` in `root` and returns its text, with paths relative to `root`. With no `base`: the working
 * tree against HEAD, plus untracked files (not ignored) as all-added. With a `base`: the working tree against the
 * merge base of `base` and HEAD, so the base branch's own commits do not count as changes.
 */
export async function gitDiff(root: string, base?: string): Promise<string> {
  const from = base ? (await git(root, ["merge-base", base, "HEAD"])).trim() : "HEAD";
  // Fixed prefixes and unquoted paths whatever the user's diff config says; --relative roots paths at `root`.
  const flags = ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--relative", "--src-prefix=a/", "--dst-prefix=b/"];
  const tracked = await git(root, [...flags, from, "--"]);
  if (base) return tracked;
  const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  return tracked + (await Promise.all(untracked.map((file) => newFileDiff(root, file)))).join("");
}
