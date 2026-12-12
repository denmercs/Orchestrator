// Verify: one commit proven in a clean checkout. The runner (server/verify-run.ts) makes these; the loop and the pages read them.
import type { RepoVerify } from "./repo-pipeline";

/** One command's row: `exit` is null when it timed out; `tail` is its last 40 non-empty lines. */
export type VerifyCommand = { cmd: string; exit: number | null; ms: number; tail: string };

/** How the story's changed files compared with its plan: the files outside it, and those listed under Scope changes; or why no check ran. */
export type VerifyScope = { outOfScope: string[]; explained: string[]; unreadable?: string[] } | "no plan files" | "off" | "not run";

/** What the runner writes to result.json. `ok` is true only when every command exited 0. */
export type VerifyResult = {
  sha: string;
  tree: string;
  ok: boolean;
  commands: VerifyCommand[];
  reason: string | null;
  scope: VerifyScope;
  /** The last testorch result read after a testorch command; null when none was readable. */
  testorch?: { flaky: string[]; groups: { cause: string; tests: string[] }[]; failed: number } | null;
  /** A link to the coverage snapshot at this commit, when recorded. */
  coverage?: string | null;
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
  /** The story's planned files (null when its plan names none) and the changes it explained; absent means no plan. */
  plan?: { files: string[] | null; explained: { path: string; reason: string }[]; unreadable?: string[] };
};

/** One recorded run, as `verify-store` keeps it. */
export type VerifyRun = VerifyResult & { storyId: string; trigger: string; base: string; at: string; coverage?: string | null };

export type VerifyState = { state: "running" } | { state: "done"; result: VerifyResult } | { state: "lost" };

/** What the runner gets: the job plus its name (`<sha12>-<n>`, also the checkout's folder) and the folders it works under. */
export type VerifyRunJob = VerifyJob & { jobId: string; home: string; tmp: string };

/** What the merge gate knows about a story's PR: whether the repo has a verify block, the story's `verify` status and the shas it names. */
export type VerifyGate = {
  configured: boolean;
  status: "queued" | "running" | "passed" | "failed" | null;
  verifySha: string | null;
  verifiedSha: string | null;
};

/** May this head merge? Compares shas only: a verified match is ok whatever the status says. */
export function mergeAllowed(gate: VerifyGate, headSha: string): { ok: true } | { ok: false; why: string } {
  if (!gate.configured) return { ok: true };
  if (gate.verifiedSha === headSha) return { ok: true };
  const short = headSha.slice(0, 7);
  if (gate.verifySha === headSha) {
    if (gate.status === "running" || gate.status === "queued") return { ok: false, why: `Verify is running on ${short}` };
    if (gate.status === "failed") return { ok: false, why: `${short} failed Verify` };
  }
  return { ok: false, why: `${short} isn't verified yet` };
}
