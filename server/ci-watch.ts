import { mergeAllowed, VERIFY_STATUS_CONTEXT, type VerifyGate } from "../shared/verify";
import type { PrStatus } from "./pr-checks";

// The CI watcher for a story PR, shared by the initiative loop and the Story pipeline. Plain code, no
// agent: each tick reads the PR through `prStatus` and this decides what happens next. A failing head
// commit gets one Fix CI agent; its push makes a new head, which CI checks again, until the checks
// pass or `maxFixes` attempts have been spent. Each caller stores the CiWatch where it keeps its
// story's state (story frontmatter, or the worktree's .harness/ci.json).
// A `maxFixes` of 0 turns Fix CI off: a new failing head is noted once (`skip`) and the story keeps
// waiting for you to merge or close the PR.

export type CiWatch = {
  // The head commit a Fix CI agent was last started for, so the same failure isn't fixed twice.
  fixedSha: string | null;
  attempts: number;
};

export type CiState = "pending" | "green" | "failing" | "none";

export type CiAction =
  | { kind: "merged" }
  | { kind: "closed" }
  | { kind: "wait"; ci: CiState }
  | { kind: "verify"; ci: "green"; headSha: string }
  | { kind: "merge"; ci: "green"; headSha: string }
  | { kind: "fix"; ci: "failing"; attempt: number; headSha: string }
  | { kind: "skip"; ci: "failing"; headSha: string; reason: string }
  | { kind: "give-up"; ci: "failing"; reason: string };

// The second Review's reason when it alone holds this head (Verify would allow it), else null.
export function secondReviewHold(gate: VerifyGate, pr: PrStatus): string | null {
  const held = mergeAllowed(gate, pr.headSha);
  if (held.ok || !mergeAllowed({ ...gate, secondReview: null }, pr.headSha).ok) return null;
  return held.why;
}

// With `autoMerge`, a green head is merged instead of waiting for you; no checks at all still waits.
// A configured `gate` (the repo has a verify block) adds Verify: a failed Verify at the head counts as a
// failing check named `Verify`, a green head merges only once it is verified, and a green head with no
// run yet asks for one. Without a gate, or with an unconfigured one, nothing changes.
export function ciAction(pr: PrStatus, watch: CiWatch, maxFixes: number, autoMerge = false, gate?: VerifyGate): CiAction {
  if (pr.state === "merged") return { kind: "merged" };
  if (pr.state === "closed") return { kind: "closed" };
  // Held only by the second Review (Verify would allow it): wait for a person, never verify or merge.
  if (gate && pr.state === "green" && secondReviewHold(gate, pr) !== null) {
    return { kind: "wait", ci: "green" };
  }
  if (gate?.configured) {
    if (gate.verifySha === pr.headSha && gate.status === "failed") {
      return ciAction({ ...pr, state: "failing", failing: [...pr.failing.filter((check) => check.name !== VERIFY_STATUS_CONTEXT), { name: "Verify", url: "", runId: null }] }, watch, maxFixes, autoMerge);
    }
    if (pr.state === "green") {
      if (mergeAllowed(gate, pr.headSha).ok) {
        return autoMerge ? { kind: "merge", ci: "green", headSha: pr.headSha } : { kind: "wait", ci: "green" };
      }
      const running = gate.verifySha === pr.headSha && (gate.status === "queued" || gate.status === "running");
      return running ? { kind: "wait", ci: "green" } : { kind: "verify", ci: "green", headSha: pr.headSha };
    }
  }
  if (pr.state === "green" && autoMerge) return { kind: "merge", ci: "green", headSha: pr.headSha };
  if (pr.state !== "failing") return { kind: "wait", ci: pr.state === "no-checks" ? "none" : pr.state };
  if (watch.fixedSha === pr.headSha) return { kind: "wait", ci: "failing" };
  if (maxFixes === 0) {
    const names = pr.failing.map((check) => check.name).join(", ");
    return { kind: "skip", ci: "failing", headSha: pr.headSha, reason: `Fix CI is off (maxFixes 0); failing: ${names}` };
  }
  if (watch.attempts >= maxFixes) {
    const names = pr.failing.map((check) => check.name).join(", ");
    return { kind: "give-up", ci: "failing", reason: `CI still failing after ${watch.attempts} fix attempts: ${names}` };
  }
  return { kind: "fix", ci: "failing", attempt: watch.attempts + 1, headSha: pr.headSha };
}
