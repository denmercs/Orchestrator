import { join } from "node:path";

/** Marker file for factory QA/review verdicts in a slice worktree. Follow-ups that reuse a parent worktree get their own file so passes are not shared. */
export function sliceHarnessStateFile(worktree: string, sliceId: string, fields: Record<string, string>): string {
  if ((fields.follow_up_of ?? "").trim()) {
    return join(worktree, ".harness", "factory-slices", sliceId, "state.md");
  }
  return join(worktree, ".harness", "state.md");
}

/** Story file for loop steps. Follow-ups reuse a parent worktree but get an isolated story so seats do not collide. */
export function sliceHarnessStoryFile(worktree: string, sliceId: string, fields: Record<string, string>): string {
  if ((fields.follow_up_of ?? "").trim()) {
    return join(worktree, ".harness", "factory-slices", sliceId, "story.md");
  }
  return join(worktree, ".harness", "story.md");
}

/** Path relative to the worktree root, for seat prompts. */
export function sliceHarnessStateRel(worktree: string, sliceId: string, fields: Record<string, string>): string {
  const abs = sliceHarnessStateFile(worktree, sliceId, fields);
  const base = worktree.replace(/\\/g, "/");
  const norm = abs.replace(/\\/g, "/");
  return norm.startsWith(`${base}/`) ? norm.slice(base.length + 1) : norm;
}