import { execFile } from "node:child_process";
import type { HeadRef } from "../shared/head-check";

/** The checkout's HEAD commit and tree, or null when git cannot say (not a repo, no commit). */
export function readHead(cwd: string): Promise<HeadRef | null> {
  return new Promise((done) =>
    execFile("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { cwd, windowsHide: true }, (error, stdout) => {
      const [sha, tree] = stdout.split(/\r?\n/).map((l) => l.trim());
      done(error || !sha || !tree ? null : { sha, tree });
    }),
  );
}
