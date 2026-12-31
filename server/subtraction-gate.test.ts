import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { storyShape } from "../shared/story-shape";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { activityFile, readActivity } from "./activity-log";
import { readStoryFiles } from "./harness-layout";
import type { Initiative, StoryFile } from "./initiative-loop/common";
import { createContext } from "./initiative-loop/context";
import { recordMerged } from "./initiative-loop/pr";
import { phaseMeta } from "./initiative-loop/common";
import type { PrStatus } from "./pr-checks";
import { phaseAlertStory } from "./phase-acceptance";
import { gateSubtraction, phaseNetLines, subtractionDone } from "./subtraction-gate";

const roots: string[] = [];
after(() => roots.forEach((root) => { rmSync(root, { recursive: true, force: true }); }));

type Spec = { status: string; net?: string; shape?: string };

// One phase folder with a story file per spec; an undefined `net` leaves net_lines out.
function phaseWith(specs: Spec[]) {
  const dir = mkdtempSync(join(tmpdir(), "subtraction-gate-"));
  roots.push(dir);
  mkdirSync(join(dir, "stories"), { recursive: true });
  specs.forEach((spec, i) => {
    const lines = [`id: S${i + 1}`, `status: ${spec.status}`, ...(spec.net === undefined ? [] : [`net_lines: ${spec.net}`]), ...(spec.shape ? [`shape: ${spec.shape}`] : [])];
    writeFileSync(join(dir, "stories", `0${i + 1}-s.md`), `---\n${lines.join("\n")}\n---\n`);
  });
  return dir;
}

test("the phase net adds merged stories only, and a blank net_lines counts 0", () => {
  // The open story's +900 must not count; the blank merged story adds nothing, as in the Phase summary.
  const dir = phaseWith([{ status: "merged", net: "6000" }, { status: "merged", net: "-250" }, { status: "merged", net: "" }, { status: "merged" }, { status: "implementing", net: "900" }]);
  assert.equal(phaseNetLines(readStoryFiles(dir)), 5750);
});

test("the phase net of no stories is 0", () => {
  assert.equal(phaseNetLines([]), 0);
});

test("a merged subtract story with negative net_lines is done", () => {
  const dir = phaseWith([{ status: "merged", net: "6000" }, { status: "merged", net: "-300", shape: "subtract" }]);
  assert.equal(subtractionDone(readStoryFiles(dir)), true);
});

for (const [name, spec] of [
  ["a positive net", { status: "merged", net: "10", shape: "subtract" }],
  ["a zero net", { status: "merged", net: "0", shape: "subtract" }],
  ["a blank net", { status: "merged", shape: "subtract" }],
  ["a story not yet merged", { status: "implementing", net: "-300", shape: "subtract" }],
  ["a negative net without the subtract shape", { status: "merged", net: "-300" }],
] as [string, Spec][]) {
  test(`${name} does not finish the subtraction`, () => {
    const dir = phaseWith([{ status: "merged", net: "6000" }, spec]);
    assert.equal(subtractionDone(readStoryFiles(dir)), false);
  });
}

const LINE = 5000;

// An initiative with one phase (titled "Ship it") holding a story file per spec, as the loop lays them out.
function initiativeWith(specs: Spec[]) {
  const root = mkdtempSync(join(tmpdir(), "subtraction-gate-"));
  roots.push(root);
  const init: Initiative = { root, slug: "demo", dir: join(root, "demo") };
  const phaseDir = join(init.dir, "phases", "1-ship");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Ship it\nacceptance: pending\n---\nGoal: ship.\n");
  specs.forEach((spec, i) => {
    const lines = [`id: S${i + 1}`, `status: ${spec.status}`, ...(spec.net === undefined ? [] : [`net_lines: ${spec.net}`]), ...(spec.shape ? [`shape: ${spec.shape}`] : [])];
    writeFileSync(join(phaseDir, "stories", `0${i + 1}-s.md`), `---\n${lines.join("\n")}\n---\n`);
  });
  return { init, phaseDir };
}

const decisions = (init: Initiative) => readActivity([activityFile(init.dir)]).filter((entry) => entry.kind === "acceptance");

test("a phase under the line is clear and files nothing", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "4000" }]);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "clear");
  assert.equal(readStoryFiles(phaseDir).length, 1);
  assert.equal(decisions(init).length, 0);
});

test("a phase with a story still open files nothing, even over the line", () => {
  // Filing mid-phase would let the subtract story merge before the open story adds its lines.
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }, { status: "implementing", net: "" }]);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "clear");
  assert.equal(readStoryFiles(phaseDir).length, 2);
  assert.equal(decisions(init).length, 0);
});

test("a line of 0 turns the gate off", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "60000" }]);
  assert.equal(gateSubtraction(init, phaseDir, 0), "clear");
  assert.equal(readStoryFiles(phaseDir).length, 1);
});

test("a phase over the line files one subtract todo story and says so once", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }]);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "filed");
  const filed = readStoryFiles(phaseDir).filter((story) => storyShape(story.meta) === "subtract");
  assert.equal(filed.length, 1);
  assert.equal(filed[0]?.meta.status, "todo");
  assert.equal(filed[0]?.meta.title, "Subtract: Ship it");
  assert.equal(filed[0]?.meta.discovered_from, "subtraction-gate");
  assert.match(readFileSync(filed[0]?.path ?? "", "utf8"), /delete, merge or simplify/i);
  assert.match(readFileSync(filed[0]?.path ?? "", "utf8"), /net-negative/);
  assert.equal(decisions(init).length, 1);
});

test("an open subtract story is waited on and no second one is filed", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }]);
  gateSubtraction(init, phaseDir, LINE);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "waiting");
  assert.equal(readStoryFiles(phaseDir).length, 2);
  assert.equal(decisions(init).length, 1);
});

test("a subtract story merged net-negative clears the gate", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }, { status: "merged", net: "-300", shape: "subtract" }]);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "clear");
  assert.equal(readStoryFiles(phaseDir).length, 2);
});

test("a subtract story merged without a net reduction blocks the phase once", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }, { status: "merged", net: "10", shape: "subtract" }]);
  assert.equal(gateSubtraction(init, phaseDir, LINE), "blocked");
  assert.equal(gateSubtraction(init, phaseDir, LINE), "blocked");
  // The phase alert reads the block; no second subtract story is filed and the decision is logged once.
  const alert = phaseAlertStory(phaseDir);
  assert.equal(alert?.meta.alert, "guardrail");
  assert.match(String(alert?.meta.blocked_reason), /subtract/i);
  assert.equal(readStoryFiles(phaseDir).length, 2);
  assert.equal(decisions(init).length, 1);
});

test("a phase already blocked for another reason keeps that block", () => {
  const { init, phaseDir } = initiativeWith([{ status: "merged", net: "6000" }, { status: "merged", net: "10", shape: "subtract" }]);
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Ship it\nacceptance: blocked\nblock_cause: bad-output\n---\nGoal: ship.\n");
  assert.equal(gateSubtraction(init, phaseDir, LINE), "blocked");
  assert.equal(phaseMeta(phaseDir).block_cause, "bad-output");
  assert.equal(decisions(init).length, 0);
});

const PR_MERGED: PrStatus = { state: "merged", number: 7, url: "u", headSha: "abc", failing: [] };
const must = (story: StoryFile | undefined) => {
  if (!story) throw new Error("fixture story S9 is missing");
  return story;
};

// recordMerged: a phase whose last open story (S2, `shape` as given, net_lines already stored) is merged by the loop.
async function mergeLastStory(earlier: Spec[], last: { net: string; shape?: string }, pipeline?: string) {
  const root = mkdtempSync(join(tmpdir(), "subtraction-merge-"));
  roots.push(root);
  const dir = join(root, ".harness", "initiatives", "demo");
  const phaseDir = join(dir, "phases", "1-ship");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  if (pipeline !== undefined) {
    mkdirSync(join(root, ".orchestrator"), { recursive: true });
    writeFileSync(join(root, ".orchestrator", "pipeline.json"), pipeline);
  }
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Ship it\n---\nGoal: ship.\n");
  for (const [i, spec] of earlier.entries()) {
    writeFileSync(join(phaseDir, "stories", `0${i + 1}-s.md`), `---\nid: E${i + 1}\nstatus: ${spec.status}\nnet_lines: ${spec.net}\n---\n`);
  }
  writeFileSync(join(phaseDir, "stories", "09-last.md"), `---\nid: S9\ntitle: Last\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\nnet_lines: ${last.net}\n${last.shape ? `shape: ${last.shape}\n` : ""}---\n\n## Goal\n\nShip it.\n`);
  const host = fakeLoopHost([]).host;
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
  });
  ctx.host = host;
  const init: Initiative = { root, slug: "demo", dir };
  const merge = () => recordMerged(ctx, host, init, must(readStoryFiles(phaseDir).find((story) => story.id === "S9")), PR_MERGED);
  return { phaseDir, merge, subtractStories: () => readStoryFiles(phaseDir).filter((story) => storyShape(story.meta) === "subtract"), acceptance: () => phaseMeta(phaseDir).acceptance };
}

test("the merge that takes a phase over the line files the subtract story and does not mark acceptance pending", async () => {
  const run = await mergeLastStory([{ status: "merged", net: "3000" }], { net: "3000" });
  await run.merge();
  assert.equal(run.subtractStories().length, 1);
  assert.equal(run.subtractStories()[0]?.meta.status, "todo");
  assert.equal(run.acceptance(), undefined);
});

test("the merge that leaves a phase under the line marks acceptance pending and files nothing", async () => {
  const run = await mergeLastStory([{ status: "merged", net: "1000" }], { net: "3000" });
  await run.merge();
  assert.equal(run.acceptance(), "pending");
  assert.equal(run.subtractStories().length, 0);
});

test("the subtract story's net-negative merge marks acceptance pending", async () => {
  const run = await mergeLastStory([{ status: "merged", net: "6000" }], { net: "-300", shape: "subtract" });
  await run.merge();
  assert.equal(run.acceptance(), "pending");
});

test("the subtract story's merge without a net reduction blocks acceptance instead of marking it pending", async () => {
  const run = await mergeLastStory([{ status: "merged", net: "6000" }], { net: "10", shape: "subtract" });
  await run.merge();
  assert.equal(run.acceptance(), "blocked");
});

test("a repo subtractLine of 8000 lets 6000 net lines pass, and 0 turns the gate off", async () => {
  for (const line of [8000, 0]) {
    const run = await mergeLastStory([{ status: "merged", net: "3000" }], { net: "3000" }, JSON.stringify({ subtractLine: line }));
    await run.merge();
    assert.equal(run.acceptance(), "pending");
    assert.equal(run.subtractStories().length, 0);
  }
});
