import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { sliceHarnessStateFile, sliceHarnessStateRel, sliceHarnessStoryFile } from "./factory-slice-harness";

test("sliceHarnessStateFile uses default path without follow_up_of", () => {
  const wt = join("wt", "scout");
  assert.equal(sliceHarnessStateFile(wt, "rib-140-typography-scout", {}), join(wt, ".harness", "state.md"));
});

test("sliceHarnessStateFile isolates follow-up slices", () => {
  const wt = join("wt", "scout");
  assert.equal(
    sliceHarnessStateFile(wt, "rib-140-typography-scout-pack", { follow_up_of: "rib-140-typography-scout" }),
    join(wt, ".harness", "factory-slices", "rib-140-typography-scout-pack", "state.md"),
  );
});

test("sliceHarnessStoryFile isolates follow-up stories", () => {
  const wt = join("wt", "scout");
  assert.equal(sliceHarnessStoryFile(wt, "rib-140-typography-scout-pack", {}), join(wt, ".harness", "story.md"));
  assert.equal(
    sliceHarnessStoryFile(wt, "rib-140-typography-scout-pack", { follow_up_of: "rib-140-typography-scout" }),
    join(wt, ".harness", "factory-slices", "rib-140-typography-scout-pack", "story.md"),
  );
});

test("sliceHarnessStateRel is worktree-relative", () => {
  const wt = join("wt", "scout");
  assert.equal(
    sliceHarnessStateRel(wt, "rib-140-typography-scout-pack", { follow_up_of: "rib-140-typography-scout" }),
    ".harness/factory-slices/rib-140-typography-scout-pack/state.md",
  );
});