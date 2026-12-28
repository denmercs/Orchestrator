import { execFileSync } from "node:child_process";
import type { FactorySlice } from "../shared/factory";
import { sliceFields } from "./factory-seat-state";
import { missionModelsApply } from "./mission-models";

const WP_ENV_DOWN_RE = /\bwp-env\b.*(?:\bdown\b|\bunavailable\b|\bunmounted\b|\bnot running\b|\bunreachable\b)|localhost:8888/i;
const TEST_OR_DOC_FILE_RE = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.md$/i;

// On QuickPress missions, when Implement only blocked because the shared :8888 wp-env preview is down,
// hand off to QA instead of aborting the slice into `implement-blocked`.
export function wpEnvOnlyBlock(mission: string, status: string): boolean {
  if (!missionModelsApply(mission)) return false;
  return WP_ENV_DOWN_RE.test(status);
}

// Lean r2: skip spawning a full QA seat when QA already passed `qa_verdict_head` and the r2 diff
// only touches test/spec/markdown files (no UI, CSS, PHP, or runtime source files changed).
export function canSkipQaOnNonUiR2(root: string, slice: FactorySlice): boolean {
  const prevHead = (sliceFields(root, slice).qa_verdict_head ?? "").trim();
  if (!prevHead || !slice.state.worktree) return false;
  try {
    const out = execFileSync("git", ["diff", "--name-only", prevHead, "HEAD"], {
      cwd: slice.state.worktree,
      encoding: "utf8",
      timeout: 15_000,
    });
    const files = out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith(".harness/"));
    return files.length > 0 && files.every((file) => TEST_OR_DOC_FILE_RE.test(file));
  } catch {
    return false;
  }
}
