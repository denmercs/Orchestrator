import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GitPort } from "./types.ts";

export function gitPort(root: string): GitPort {
  const run = (args: string[]): Buffer | null => {
    try {
      return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 30 });
    } catch {
      return null;
    }
  };
  const text = (args: string[]): string | null => run(args)?.toString("utf8").trim() || null;
  const commit = () => text(["rev-parse", "HEAD"]);
  return {
    commit,
    codeHash() {
      const head = commit();
      if (!head) return null;
      const diff = run(["diff", "HEAD", "--binary"]);
      // `git diff` leaves out untracked files, so their paths and contents join the hash.
      const untracked = (run(["ls-files", "--others", "--exclude-standard", "-z"])?.toString("utf8") ?? "").split("\0").filter(Boolean);
      if ((!diff || diff.length === 0) && untracked.length === 0) return head;
      const hash = createHash("sha256").update(diff ?? "");
      for (const path of untracked.sort()) {
        hash.update(`\0${path}\0`);
        try {
          hash.update(readFileSync(join(root, path)));
        } catch {
          // A file that vanished or cannot be read still counts by its path.
        }
      }
      return `${head}+${hash.digest("hex").slice(0, 8)}`;
    },
    mergeBase: (base) => text(["merge-base", "HEAD", base]),
  };
}
