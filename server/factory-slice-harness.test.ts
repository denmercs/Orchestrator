import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSlice, sliceDir } from "./factory-layout";
import { sliceHarness } from "./factory-slice-harness";

const worktreeIn = (root: string, name: string) => {
  const wt = join(root, "wts", name);
  mkdirSync(wt, { recursive: true });
  return wt;
};

test("sliceHarness gives a plain slice the shared state and story files", () => {
  const root = mkdtempSync(join(tmpdir(), "slice-harness-"));
  const wt = worktreeIn(root, "a");
  mkdirSync(sliceDir(root, "m1", "a"), { recursive: true });
  writeFileSync(join(sliceDir(root, "m1", "a"), "state.md"), `---\nworktree: ${wt}\n---\n`);

  const h = sliceHarness(root, readSlice(root, "m1", "a"));

  assert.deepEqual(h, {
    isolated: false,
    state: join(wt, ".harness", "state.md"),
    story: join(wt, ".harness", "story.md"),
    proof: join(sliceDir(root, "m1", "a"), "proof.md"),
    stateRel: ".harness/state.md",
  });
  assert.equal(existsSync(join(wt, ".harness", "factory-slices")), false);
});

test("sliceHarness keeps a follow-up with its own worktree on the shared files", () => {
  const root = mkdtempSync(join(tmpdir(), "slice-harness-"));
  const parentWt = worktreeIn(root, "parent");
  const ownWt = worktreeIn(root, "own");
  const make = (id: string, lines: string[]) => {
    mkdirSync(sliceDir(root, "m1", id), { recursive: true });
    writeFileSync(join(sliceDir(root, "m1", id), "state.md"), `---\n${lines.join("\n")}\n---\n`);
  };
  make("parent", [`worktree: ${parentWt}`]);
  make("child", ["follow_up_of: parent", `worktree: ${ownWt}`]);

  const h = sliceHarness(root, readSlice(root, "m1", "child"));

  assert.equal(h.isolated, false);
  assert.equal(h.state, join(ownWt, ".harness", "state.md"));
  assert.equal(h.story, join(ownWt, ".harness", "story.md"));
  assert.equal(h.stateRel, ".harness/state.md");
  assert.equal(existsSync(join(ownWt, ".harness", "factory-slices")), false);
});

test("sliceHarness isolates a follow-up that shares its parent's worktree and creates the folder", () => {
  const root = mkdtempSync(join(tmpdir(), "slice-harness-"));
  const wt = worktreeIn(root, "shared");
  for (const [id, lines] of [["parent", [`worktree: ${wt}`]], ["child", ["follow_up_of: parent", `worktree: ${wt}`]]] as const) {
    mkdirSync(sliceDir(root, "m1", id), { recursive: true });
    writeFileSync(join(sliceDir(root, "m1", id), "state.md"), `---\n${lines.join("\n")}\n---\n`);
  }

  const h = sliceHarness(root, readSlice(root, "m1", "child"));

  const own = join(wt, ".harness", "factory-slices", "child");
  assert.deepEqual(h, {
    isolated: true,
    state: join(own, "state.md"),
    story: join(own, "story.md"),
    proof: join(sliceDir(root, "m1", "child"), "proof.md"),
    stateRel: ".harness/factory-slices/child/state.md",
  });
  assert.equal(existsSync(own), true);
});

test("sliceHarness leaves a shared-worktree follow-up's folder uncreated when the worktree is gone", () => {
  const root = mkdtempSync(join(tmpdir(), "slice-harness-"));
  const wt = join(root, "wts", "gone");
  for (const [id, lines] of [["parent", [`worktree: ${wt}`]], ["child", ["follow_up_of: parent", `worktree: ${wt}`]]] as const) {
    mkdirSync(sliceDir(root, "m1", id), { recursive: true });
    writeFileSync(join(sliceDir(root, "m1", id), "state.md"), `---\n${lines.join("\n")}\n---\n`);
  }

  const h = sliceHarness(root, readSlice(root, "m1", "child"));

  assert.equal(h.isolated, true);
  assert.equal(existsSync(wt), false);
});
