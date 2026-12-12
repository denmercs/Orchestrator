// Verify as the Control Room shows it: the gate for a story and the chip on its running row.
import type { RunningView } from "../shared/control-room";
import type { VerifyGate, VerifyResult, VerifyRun } from "../shared/verify";
import { gateOf, repoVerify } from "./verify-gate";

// The merge gate for a story: its frontmatter plus the repo's verify block.
export function storyGate(repo: string, meta: Record<string, string | undefined>): VerifyGate {
  return gateOf(meta, repoVerify(repo));
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "");

// The Verify fields of a running row. `verifyLabel` is the chip text; null before a PR exists (or when nothing has run yet).
export function verifyChip(meta: Record<string, string | undefined>, gate: VerifyGate): Pick<RunningView, "verify" | "verifiedSha" | "verifyLabel"> {
  const hasPr = Number(meta.pr) > 0;
  const fields = { verify: gate.status, verifiedSha: gate.verifiedSha };
  if (!hasPr) return { ...fields, verifyLabel: null };
  if (!gate.configured) return { ...fields, verifyLabel: "Not verified: no verify commands" };
  if (gate.status === "running" || gate.status === "queued") {
    const again = gate.verifiedSha !== null && gate.verifiedSha !== gate.verifySha;
    return { ...fields, verifyLabel: again ? "Re-verifying" : `Verifying ${short(gate.verifySha)}`.trim() };
  }
  if (gate.status === "failed") return { ...fields, verifyLabel: "Verify failed" };
  if (gate.status === "passed" && gate.verifiedSha) return { ...fields, verifyLabel: `Verified ${short(gate.verifiedSha)}` };
  return { ...fields, verifyLabel: null };
}

// The Needs-you sentence for a failed run: the first failing command, or the files a scope failure names, or its reason.
// Root causes and flaky tests are added only when the run carries them.
export function verifyFailedSentence(run: VerifyRun): string {
  const head = `Verify failed at ${short(run.sha)}`;
  const failed = run.commands.find((c) => c.exit !== 0);
  if (failed) {
    const how = failed.exit === null ? "timed out" : `exited ${failed.exit}`;
    const notes = run.testorch
      ? [
          run.testorch.groups.length > 0 ? `${run.testorch.groups.length} root ${run.testorch.groups.length === 1 ? "cause" : "causes"}` : "",
          run.testorch.flaky.length > 0 ? `${run.testorch.flaky.length} flaky ignored` : "",
        ].filter(Boolean)
      : [];
    return `${head}: \`${failed.cmd}\` ${how}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
  }
  if (typeof run.scope === "object" && run.scope.outOfScope.length > 0) return `${head}: the story changed files outside its plan: ${run.scope.outOfScope.join(", ")}`;
  return run.reason ? `${head}: ${run.reason}` : `${head}.`;
}

export const COULDNT_RUN = "Verify couldn't run: ";

// Why a result is an infrastructure problem and not a verdict: no command ran and the scope check did not fail
// (no checkout, missing commit, couldn't list the changes). Null for a real pass or failure.
export function couldNotRun(result: VerifyResult): string | null {
  if (result.ok || result.commands.length > 0) return null;
  if (typeof result.scope === "object" && result.scope.outOfScope.length > 0) return null;
  return result.reason ?? "no reason recorded";
}
