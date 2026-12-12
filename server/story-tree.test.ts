import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultTree, PHASE_KINDS, type LoopTree } from "../shared/loop-tree";
import { pipelineSettings } from "../shared/pipeline";
import { beginStory, behaviourStep, edge, labelStep, phaseOf, prPhaseId, startPhase, storyTree, writeStoryTree } from "./story-tree";

const tree = defaultTree(pipelineSettings.schema.parse({}));
const worktree = () => mkdtempSync(join(tmpdir(), "story-tree-"));
const snapshot = (dir: string) => join(dir, ".harness", "loop-tree.json");

test("each phase kind behaves as its built-in step; a custom phase has none", () => {
  assert.deepEqual(
    PHASE_KINDS.map((kind) => [kind, behaviourStep(kind)]),
    [
      ["plan", "plan"],
      ["diagnose", "diagnose"],
      ["implement", "implement"],
      ["review", "review"],
      ["verify", "verify"],
      ["custom", null],
      ["open-pr", "pr"],
      ["fix-ci", "fix"],
    ],
  );
});

test("a story starts at start.story and a bug at start.bug, and an unknown id has no phase", () => {
  const renamed: LoopTree = { ...tree, start: { story: "design", bug: "triage" } };
  const phases = [...tree.phases, { ...tree.phases[0], id: "design" }, { ...tree.phases[1], id: "triage" }];
  const custom = { ...renamed, phases };
  assert.equal(startPhase(custom, "story")?.id, "design");
  assert.equal(startPhase(custom, "bug")?.id, "triage");
  assert.equal(startPhase(tree, "bug")?.id, "diagnose");
  assert.equal(phaseOf(tree, "review")?.kind, "review");
  assert.equal(phaseOf(tree, "nope"), null);
  assert.equal(startPhase(renamed, "story"), null);
});

test("edge returns the pass or fail target, or null when the run ends or the phase is unknown", () => {
  assert.equal(edge(tree, "review", "pass"), "verify");
  assert.equal(edge(tree, "review", "fail"), "implement");
  assert.equal(edge(tree, "plan", "fail"), null);
  assert.equal(edge(tree, "pr", "pass"), null);
  assert.equal(edge(tree, "nope", "pass"), null);
});

test("storyTree: a missing snapshot is the fallback, silently", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(storyTree(worktree(), tree), tree);
  assert.equal(warn.mock.callCount(), 0);
});

test("storyTree: a corrupt or invalid snapshot is the fallback with a warning", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const body of ["{not json", JSON.stringify({ start: { story: "x", bug: "y" }, phases: [] })]) {
    const dir = worktree();
    mkdirSync(join(dir, ".harness"));
    writeFileSync(snapshot(dir), body);
    assert.equal(storyTree(dir, tree), tree);
  }
  assert.equal(warn.mock.callCount(), 2);
});

test("writeStoryTree creates .harness and storyTree reads the same tree back", () => {
  const dir = worktree();
  const edited: LoopTree = { ...tree, phases: tree.phases.map((p) => (p.id === "plan" ? { ...p, label: "Think" } : p)) };
  writeStoryTree(dir, edited);
  assert.deepEqual(JSON.parse(readFileSync(snapshot(dir), "utf8")), edited);
  assert.deepEqual(storyTree(dir, tree), edited);
});

test("a rewritten snapshot is read again, not served from the cache", () => {
  const dir = worktree();
  writeStoryTree(dir, tree);
  assert.equal(storyTree(dir, tree).start.story, "plan");

  writeStoryTree(dir, { ...tree, start: { story: "diagnose", bug: "plan" } });

  assert.equal(storyTree(dir, tree).start.story, "diagnose");
});

test("a start phase that can't run a story comes back with the reason; a runnable one does not", () => {
  const audit = { id: "audit", label: "Audit", kind: "custom" as const, runs: null, extras: [], onPass: "implement", onFail: null };
  const custom: LoopTree = { ...tree, phases: [...tree.phases, audit], start: { story: "audit", bug: "diagnose" } };

  assert.match(beginStory(worktree(), custom, "story").blocked ?? "", /Audit/);
  assert.equal(beginStory(worktree(), custom, "bug").blocked, undefined);
});

test("labelStep maps a loop-kind to its step, else uses loop-step; prPhaseId is the open-pr phase's id", () => {
  assert.equal(labelStep({ "loop-step": "repair", "loop-kind": "fix-ci" }), "fix");
  assert.equal(labelStep({ "loop-step": "plan" }), "plan");
  assert.equal(prPhaseId({ ...tree, phases: tree.phases.map((p) => (p.kind === "open-pr" ? { ...p, id: "ship" } : p)) }), "ship");
});
