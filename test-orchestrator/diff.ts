import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Changed new-side line numbers (1-based, ascending) for one file. */
export type ChangedFile = { file: string; lines: number[] };

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses `git diff -U0` text into changed new-side lines per file.
 * A rename reports the new path. A pure deletion reports the line that now sits where the
 * removed lines were, so the function around it counts as changed. Deleted and binary
 * files are skipped.
 */
export function parseDiff(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: ChangedFile | undefined;

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      current = undefined;
    } else if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      // "+++ /dev/null" is a deleted file; others read "+++ b/<path>".
      current = path === "/dev/null" ? undefined : { file: path.replace(/^b\//, ""), lines: [] };
      if (current) files.push(current);
    } else if (current) {
      const hunk = HUNK.exec(line);
      if (!hunk) continue;
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) current.lines.push(start + 1);
      else for (let i = 0; i < count; i++) current.lines.push(start + i);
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
 * Runs `git diff -U0` in `root` and returns its text. With no `base`: the working tree against HEAD, plus
 * untracked files (not ignored) as all-added. With a `base`: the working tree against the merge base of
 * `base` and HEAD, so the base branch's own commits do not count as changes.
 */
export async function gitDiff(root: string, base?: string): Promise<string> {
  const from = base ? (await git(root, ["merge-base", base, "HEAD"])).trim() : "HEAD";
  const tracked = await git(root, ["diff", "-U0", "--no-color", "--no-ext-diff", from, "--"]);
  if (base) return tracked;
  const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  return tracked + (await Promise.all(untracked.map((file) => newFileDiff(root, file)))).join("");
}
