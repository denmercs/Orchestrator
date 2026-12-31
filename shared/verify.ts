// Verify: one commit proven in a clean checkout. The runner (server/verify-run.ts) makes these; the loop and the pages read them.
import type { RepoVerify } from "./repo-pipeline";

/** One command's row: `exit` is null when it timed out; `tail` is its last 40 non-empty lines. `kind: "lint"` marks the lint step's row, whose `lintFiles` is how many changed files it checked; `kind: "proof"` marks the run-it proof's row. */
export type VerifyCommand = { cmd: string; exit: number | null; ms: number; tail: string; kind?: "lint" | "proof"; lintFiles?: number };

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
  /** What the one-verify-at-a-time lock compares; jobs without it fall back to `repo`. */
  repoKey?: string;
  sha: string;
  branch?: string;
  base: string;
  config: RepoVerify;
  storyId: string;
  trigger: string;
  /** Checks run over the story's diff before the checkout (from its shape, e.g. "no-growth"); absent or empty means none. */
  checks?: string[];
  /** The story's planned files (null when its plan names none) and the changes it explained; absent means no plan. */
  plan?: { files: string[] | null; explained: { path: string; reason: string }[]; unreadable?: string[] };
  /** The run-it proof: run after the commands pass and its output must contain `expect`. "exempt" (or absent) adds no row; null means the plan has none, which is a failing proof row. */
  proof?: { cmd: string; expect: string } | "exempt" | null;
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
  /** The second Review's hold: null when it doesn't apply; `stale` is the changed high-risk files, or null when this head isn't compared yet. */
  secondReview: { stale: string[] | null } | null;
};

/** May this head merge? Verify's verdict compares shas only (a verified match is ok whatever the status says); then the second Review's hold applies, with or without a verify block. */
export function mergeAllowed(gate: VerifyGate, headSha: string): { ok: true } | { ok: false; why: string } {
  const verify = verifyAllowed(gate, headSha);
  if (!verify.ok) return verify;
  const second = gate.secondReview;
  if (!second) return { ok: true };
  if (second.stale === null) return { ok: false, why: "High-risk files not yet compared with the second Review" };
  if (second.stale.length > 0) return { ok: false, why: `High-risk files changed since the second Review: ${second.stale.join(", ")}` };
  return { ok: true };
}

function verifyAllowed(gate: VerifyGate, headSha: string): { ok: true } | { ok: false; why: string } {
  if (!gate.configured) return { ok: true };
  if (gate.verifiedSha === headSha) return { ok: true };
  const short = headSha.slice(0, 7);
  if (gate.verifySha === headSha) {
    if (gate.status === "running" || gate.status === "queued") return { ok: false, why: `Verify is running on ${short}` };
    if (gate.status === "failed") return { ok: false, why: `${short} failed Verify` };
  }
  return { ok: false, why: `${short} isn't verified yet` };
}

/** The GitHub commit status context Verify posts under (opt-in: `verify.githubStatus`). */
export const VERIFY_STATUS_CONTEXT = "orchestrator/verify";

const STATUS_MAX = 140;

/** The commit status a stored run maps to: success, failure, or error when no command ran. */
export function verifyStatusOf(run: VerifyRun): { state: "success" | "failure" | "error"; description: string } {
  const cut = (s: string) => s.slice(0, STATUS_MAX);
  if (run.ok) {
    const secs = Math.round(run.commands.reduce((n, c) => n + c.ms, 0) / 1000);
    const m = Math.floor(secs / 60);
    return { state: "success", description: cut(`passed in ${m > 0 ? `${m}m ` : ""}${secs % 60}s`) };
  }
  if (run.commands.length === 0) {
    return { state: "error", description: cut(`Verify couldn't run: ${run.reason ?? "no reason recorded"}`) };
  }
  const bad = run.commands.find((c) => c.exit !== 0);
  if (bad) return { state: "failure", description: cut(bad.exit === null ? `${bad.cmd} timed out` : `${bad.cmd} exited ${bad.exit}`) };
  if (typeof run.scope === "object" && run.scope.outOfScope.length > 0) {
    return { state: "failure", description: cut(`changed files outside its plan: ${run.scope.outOfScope.join(", ")}`) };
  }
  return { state: "failure", description: cut(run.reason ?? "Verify failed") };
}
