import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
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
      if (!diff || diff.length === 0) return head;
      return `${head}+${createHash("sha256").update(diff).digest("hex").slice(0, 8)}`;
    },
    mergeBase: (base) => text(["merge-base", "HEAD", base]),
  };
}
