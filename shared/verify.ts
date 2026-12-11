// Verify: one commit proven in a clean checkout. The runner (server/verify-run.ts) makes these; the loop and the pages read them.
import type { RepoVerify } from "./repo-pipeline";

/** One command's row: `exit` is null when it timed out; `tail` is its last 40 non-empty lines. */
export type VerifyCommand = { cmd: string; exit: number | null; ms: number; tail: string };

/** What the runner writes to result.json. `ok` is true only when every command exited 0. */
export type VerifyResult = {
  sha: string;
  tree: string;
  ok: boolean;
  commands: VerifyCommand[];
  reason: string | null;
};

/** What `startVerify` is given. `branch` is fetched from origin first when set. */
export type VerifyJob = {
  repo: string;
  sha: string;
  branch?: string;
  base: string;
  config: RepoVerify;
  storyId: string;
  trigger: string;
};

/** One recorded run, as `verify-store` keeps it. */
export type VerifyRun = VerifyResult & { storyId: string; trigger: string; base: string; at: string };

export type VerifyState = { state: "running" } | { state: "done"; result: VerifyResult } | { state: "lost" };

/** What the runner gets: the job plus its name (`<sha12>-<n>`, also the checkout's folder) and the folders it works under. */
export type VerifyRunJob = VerifyJob & { jobId: string; home: string; tmp: string };
