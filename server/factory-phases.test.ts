import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { MARKERS } from "../shared/story-method";
import { sliceDir } from "./factory-layout";
import {
  planSteeredForAgent,
  planSteerKey,
  sliceBuildMarkerState,
} from "./factory-phases";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { frontmatter } from "./harness-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harnessSlice(worktree: string, followUpOf = "parent"): FactorySlice {
  const root = mkdtempSync(join(tmpdir(), "fp-"));
  roots.push(root);
  const mission = "m1";
  const id = "s1";
  mkdirSync(sliceDir(root, mission, id), { recursive: true });
  writeFileSync(
    join(sliceDir(root, mission, id), "state.md"),
    `---\nphase: build\nrun: on\nworktree: ${worktree}\nfollow_up_of: ${followUpOf}\n---\n`,
  );
  return {
    id,
    mission,
    state: parseSliceState(frontmatter(readFileSync(join(sliceDir(root, mission, id), "state.md"), "utf8"))),
    spec: "",
    design: "",
    proof: "",
  };
}

test("sliceBuildMarkerState falls back to shared .harness/state.md for follow-ups", () => {
  const root = mkdtempSync(join(tmpdir(), "fp-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness", "factory-slices", "s1"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "factory-slices", "s1", "state.md"), "---\n---\n\n## Status\n\n");
  writeFileSync(join(worktree, ".harness", "state.md"), `## Status\n${MARKERS.planDone}\n`);
  const slice = harnessSlice(worktree);
  const built = sliceBuildMarkerState(root, slice);
  assert.equal(built.marker, MARKERS.planDone);
  assert.match(built.file, /state\.md$/);
});

test("planSteerKey and planSteeredForAgent recognize legacy steered: plan", () => {
  assert.equal(planSteerKey("p-1"), "plan@p-1");
  assert.ok(planSteeredForAgent("plan@p-1", "p-1"));
  assert.ok(planSteeredForAgent("plan", "p-1"));
  assert.ok(!planSteeredForAgent("plan@other", "p-1"));
});