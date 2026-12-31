import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactorySlice } from "../shared/factory";
import { readSlice, sliceDir } from "./factory-layout";
import { frontmatter } from "./harness-layout";

export type SliceHarness = { isolated: boolean; state: string; story: string; proof: string; stateRel: string };

const readFields = (root: string, mission: string, id: string) => {
  const file = join(sliceDir(root, mission, id), "state.md");
  return frontmatter(existsSync(file) ? readFileSync(file, "utf8") : "");
};

/** Where a slice's harness files live. A follow-up that shares its parent's worktree gets `.harness/factory-slices/<id>/` (created when the worktree exists); every other slice uses `.harness/state.md` and `story.md`. */
export function sliceHarness(root: string, slice: FactorySlice): SliceHarness {
  const worktree = slice.state.worktree;
  const parent = (readFields(root, slice.mission, slice.id).follow_up_of ?? "").trim();
  const parentWorktree = parent ? (readSlice(root, slice.mission, parent).state.worktree) : "";
  const isolated = Boolean(worktree) && parentWorktree === worktree;
  const dir = isolated ? join(worktree, ".harness", "factory-slices", slice.id) : join(worktree, ".harness");
  if (isolated && existsSync(worktree)) mkdirSync(dir, { recursive: true });
  return {
    isolated,
    state: join(dir, "state.md"),
    story: join(dir, "story.md"),
    proof: join(sliceDir(root, slice.mission, slice.id), "proof.md"),
    stateRel: isolated ? `.harness/factory-slices/${slice.id}/state.md` : ".harness/state.md",
  };
}
