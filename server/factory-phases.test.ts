import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { MARKERS } from "../shared/story-method";
import { sliceDir } from "./factory-layout";
import {
  leaveBuild,
  leaveTest,
  planSteeredForAgent,
  planSteerKey,
  sliceBuildMarkerState,
  stallEmptyBuild,
  TEST_DONE,
  TEST_FAILED,
} from "./factory-phases";
import { leaveReview } from "./factory-ship";
import { missionSubagentCycles } from "./factory-seat-state";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { frontmatter } from "./harness-layout";
import { QUICKPRESS_REA_MISSION } from "./mission-models";
import { setTuning } from "./tuning";
import type { TickPaseo } from "./factory-tick";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A follow-up `s1` and its parent `parent` in one factory root; `shared` makes them run in the same worktree. */
function harnessSlice(root: string, worktree: string, shared: boolean): FactorySlice {
  const mission = "m1";
  const id = "s1";
  for (const [name, lines] of [
    ["parent", `worktree: ${shared ? worktree : join(worktree, "other")}\n`],
    [id, `phase: build\nrun: on\nworktree: ${worktree}\nfollow_up_of: parent\n`],
  ] as const) {
    mkdirSync(sliceDir(root, mission, name), { recursive: true });
    writeFileSync(join(sliceDir(root, mission, name), "state.md"), `---\n${lines}---\n`);
  }
  return {
    id,
    mission,
    state: parseSliceState(frontmatter(readFileSync(join(sliceDir(root, mission, id), "state.md"), "utf8"))),
    spec: "",
    design: "",
    proof: "",
  };
}

test("sliceBuildMarkerState falls back to shared .harness/state.md only for a follow-up sharing its parent's worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "fp-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness", "factory-slices", "s1"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "factory-slices", "s1", "state.md"), "---\n---\n\n## Status\n\n");
  writeFileSync(join(worktree, ".harness", "state.md"), `## Status\n${MARKERS.planDone}\n`);
  const shared = sliceBuildMarkerState(root, harnessSlice(root, worktree, true));
  assert.equal(shared.marker, MARKERS.planDone);
  assert.equal(shared.file, join(worktree, ".harness", "state.md"));
  // Own worktree: the plain file is the slice's file, never a fallback from the isolated folder.
  const own = sliceBuildMarkerState(root, harnessSlice(root, worktree, false));
  assert.equal(own.marker, MARKERS.planDone);
  assert.equal(own.file, join(worktree, ".harness", "state.md"));
});

test("planSteerKey and planSteeredForAgent recognize legacy steered: plan", () => {
  assert.equal(planSteerKey("p-1"), "plan@p-1");
  assert.ok(planSteeredForAgent("plan@p-1", "p-1"));
  assert.ok(planSteeredForAgent("plan", "p-1"));
  assert.ok(!planSteeredForAgent("plan@other", "p-1"));
});

function makeQuickpressBuildSlice(kind: "ship" | "scout", marker: string, storyStep = "implement") {
  const root = mkdtempSync(join(tmpdir(), "qp-build-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  execFileSync("git", ["config", "user.email", "t@test"], { cwd: worktree });
  execFileSync("git", ["config", "user.name", "t"], { cwd: worktree });
  writeFileSync(join(worktree, "code.ts"), "x");
  execFileSync("git", ["add", "code.ts"], { cwd: worktree });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: worktree });
  const story = join(worktree, ".harness", "story.md");
  writeFileSync(story, `---\nstep: ${storyStep}\nround: 1\nstatus: implementing\n---\n`);
  writeFileSync(join(worktree, ".harness", "state.md"), `# S\n\n## Status\n${marker}\n\n## Cycles\n- [x] Cycle 1 — done\n`);
  const dir = sliceDir(root, QUICKPRESS_REA_MISSION, "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "mission.md"), "Outcome: ok.\n");
  writeFileSync(
    join(dir, "state.md"),
    `---\nkind: ${kind}\nphase: build\nrun: on\nworktree: ${worktree}\nstory: ${story}\nagent: b-1\n---\n`,
  );
  const slice: FactorySlice = {
    id: "s1",
    mission: QUICKPRESS_REA_MISSION,
    state: parseSliceState(frontmatter(readFileSync(join(dir, "state.md"), "utf8"))),
    spec: "Do it.",
    design: "",
    proof: "",
  };
  return { root, worktree, dir, slice };
}

test("quickpress-rea ship slice advances on implement-done even when provider omits lastMessage", async () => {
  const { root, dir, slice } = makeQuickpressBuildSlice("ship", MARKERS.implementDone);
  const commits: string[] = [];
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastMessage: null } }) }),
      create: async () => ({ id: "x" }),
    },
    commit: async () => {
      commits.push("yes");
      return true;
    },
    buildGate: async () => [],
  };
  const result = await leaveBuild(root, slice, ports, {
    id: "s1",
    title: "s1",
    body: "Do it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  });
  assert.deepEqual(result, { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(frontmatter(readFileSync(join(dir, "state.md"), "utf8")).phase, "test");
});

test("quickpress-rea ship slice blocks on implement-blocked", async () => {
  const { root, dir, slice } = makeQuickpressBuildSlice("ship", MARKERS.implementBlocked);
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastMessage: null } }) }),
      create: async () => ({ id: "x" }),
    },
  };
  const result = await leaveBuild(root, slice, ports, {
    id: "s1",
    title: "s1",
    body: "Do it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  });
  assert.equal(result?.kind, "waiting");
  assert.equal(frontmatter(readFileSync(join(dir, "state.md"), "utf8")).ready, "blocked");
});

test("quickpress-rea scout ignores leftover implement-done without build-done in proof.md", async () => {
  const { root, slice } = makeQuickpressBuildSlice("scout", MARKERS.implementDone, "rea-scout");
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastMessage: null } }) }),
      create: async () => ({ id: "x" }),
    },
    commit: async () => {
      throw new Error("should not commit scout without build-done");
    },
  };
  const result = await leaveBuild(root, slice, ports, {
    id: "s1",
    title: "s1",
    body: "Do it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  });
  assert.equal(result, null);
});

test("stallEmptyBuild uses file-based completion markers instead of lastMessage phrasing", async () => {
  for (const kind of ["ship", "scout"] as const) {
    const { root, slice } = makeQuickpressBuildSlice(kind, "implement-running", kind === "scout" ? "rea-scout" : "implement");
    const sent: string[] = [];
    const ports: TickPaseo = {
      agents: { ref: () => ({ refresh: async () => null }), create: async () => ({ id: "x" }) },
      send: async (_id, text) => {
        sent.push(text);
      },
    };
    const result = await stallEmptyBuild(root, slice, ports, "b-1");
    assert.equal(result?.kind, "waiting");
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0], /say the build is done/i);
    assert.match(sent[0], /build-done/);
    if (kind === "ship") assert.match(sent[0], /implement-done/);
    else assert.doesNotMatch(sent[0], /implement-done/);
  }
});

test("leaveTest retires failed scout QA seat and bumps round when bouncing back to build", async () => {
  const { root, worktree, dir, slice } = makeQuickpressBuildSlice("scout", TEST_FAILED, "rea-scout");
  const statePath = join(dir, "state.md");
  writeFileSync(
    statePath,
    readFileSync(statePath, "utf8").replace("agent: b-1", "agent: qa-1\nseat: qa\nphase: test\nqa_nudged: qa-1"),
  );
  const testSliceObj: FactorySlice = {
    ...slice,
    state: parseSliceState(frontmatter(readFileSync(statePath, "utf8"))),
  };
  const ports: TickPaseo = {
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: [] } }) } } as unknown as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: [], sources: [] }),
      readAgentConfig: async () => ({ provider: "antigravity/gemini-helium" }),
    },
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }) }),
      create: async () => ({ id: "x" }),
    },
  };
  const result = await leaveTest(root, testSliceObj, ports, {
    id: "s1",
    title: "s1",
    body: "Do it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  });
  assert.deepEqual(result, { kind: "advanced", slice: "s1", phase: "build" });
  const updated = frontmatter(readFileSync(statePath, "utf8"));
  assert.match(updated.retired_agents ?? "", /\bqa-1\b/);
  assert.equal(updated.qa_nudged, undefined);
  assert.equal(frontmatter(readFileSync(join(worktree, ".harness", "story.md"), "utf8")).round, "2");
});

function ctxFor(slice: FactorySlice) {
  return {
    id: slice.id,
    title: slice.id,
    body: "Do it.",
    ticketKey: null,
    ticketUrl: null,
    storyFile: slice.state.story,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: slice.id,
    base: "origin/main",
  };
}

function writeQpPipeline(root: string) {
  writeFileSync(
    join(root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "pipeline.json"),
    JSON.stringify({
      steps: {
        implement: { provider: "antigravity/gemini-helium", modeId: "full-access" },
        review: { provider: "antigravity/gemini-4-neon", modeId: "full-access" },
      },
      seats: {},
    }),
  );
}

test("missionSubagentCycles defaults false for quickpress-rea, true elsewhere, and honors frontmatter", () => {
  const root = mkdtempSync(join(tmpdir(), "msc-"));
  roots.push(root);
  const putMission = (name: string, body: string) => {
    const dir = join(root, ".harness", "factory", "missions", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mission.md"), body);
  };
  putMission(QUICKPRESS_REA_MISSION, "Outcome: ok.\n");
  putMission("other", "Outcome: ok.\n");
  assert.equal(missionSubagentCycles(root, QUICKPRESS_REA_MISSION), false);
  assert.equal(missionSubagentCycles(root, "other"), true);
  putMission(QUICKPRESS_REA_MISSION, "---\nsubagent_cycles: on\n---\nOutcome: ok.\n");
  putMission("other", "---\nsubagent_cycles: off\n---\nOutcome: ok.\n");
  assert.equal(missionSubagentCycles(root, QUICKPRESS_REA_MISSION), true);
  assert.equal(missionSubagentCycles(root, "other"), false);
});

test("quickpress-rea implement-done after cycle 1 advances to cycle 2 even if proof.md contains build-done", async () => {
  const { root, worktree, dir, slice } = makeQuickpressBuildSlice("ship", MARKERS.implementDone, "implement");
  writeQpPipeline(root);
  writeFileSync(
    join(worktree, ".harness", "story.md"),
    `---\nstep: implement\nround: 1\ncycle: 1\nstatus: implementing\n---\n`,
  );
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    `# S\n\n## Status\n${MARKERS.implementDone}\n\n## Cycles\n- [x] Cycle 1 — first\n- [ ] Cycle 2 — second\n`,
  );
  writeFileSync(join(dir, "proof.md"), "build-done\n");
  const commits: string[] = [];
  const created: { prompt: string; labels: Record<string, string> }[] = [];
  const ports: TickPaseo = {
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: [] } }) } } as unknown as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: [], sources: [] }),
      readAgentConfig: async () => ({ provider: "antigravity/gemini-helium" }),
    },
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastMessage: null } }) }),
      create: async (spec) => {
        created.push({ prompt: spec.prompt, labels: spec.labels ?? {} });
        return { id: "c-2" };
      },
    },
    commit: async () => {
      commits.push("cycle-1");
      return true;
    },
    buildGate: async () => [],
  };
  const result = await leaveBuild(root, { ...slice, proof: "build-done\n" }, ports, ctxFor(slice));
  assert.deepEqual(result, { kind: "restarted", slice: "s1", agent: "c-2" });
  assert.equal(commits.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "implement");
  assert.doesNotMatch(created[0].prompt, /write `build-done` in this slice's `proof\.md`/);
  assert.match(created[0].prompt, /Do not write `build-done` in `proof\.md` while other cycles remain/);
  assert.equal(frontmatter(readFileSync(join(dir, "state.md"), "utf8")).phase, "build");
});

test("leaveReview uses light review after QA verified current head and honors review_mode: full override", async () => {
  const { root, worktree, dir, slice } = makeQuickpressBuildSlice("ship", TEST_DONE, "implement");
  writeQpPipeline(root);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
  const statePath = join(dir, "state.md");
  writeFileSync(
    statePath,
    readFileSync(statePath, "utf8").replace("phase: build", `phase: review\nverdict: ${TEST_DONE}\nqa_verdict_head: ${head}`).replace("agent: b-1", "agent:"),
  );
  const reviewSlice: FactorySlice = { ...slice, state: parseSliceState(frontmatter(readFileSync(statePath, "utf8"))) };
  const prompts: string[] = [];
  const ports: TickPaseo = {
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: [] } }) } } as unknown as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: [], sources: [] }),
      readAgentConfig: async () => ({ provider: "antigravity/gemini-4-neon" }),
    },
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        prompts.push(spec.prompt);
        return { id: `r-${prompts.length}` };
      },
    },
  };
  await leaveReview(root, reviewSlice, ports, ctxFor(reviewSlice));
  assert.match(prompts[0], /Do not run the full test suite, full lint or build/);

  // Round 2 light re-review
  writeFileSync(join(worktree, ".harness", "story.md"), `---\nstep: implement\nround: 2\nstatus: testing\n---\n`);
  await leaveReview(root, reviewSlice, ports, ctxFor(reviewSlice));
  assert.match(prompts[1], /check the review fixes and list what is still open/i);
  assert.match(prompts[1], /Do not run the full test suite, full lint or build/);

  // Explicit review_mode: full overrides back to full review
  writeFileSync(join(root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "mission.md"), "---\nreview_mode: full\n---\nOutcome: ok.\n");
  writeFileSync(join(worktree, ".harness", "story.md"), `---\nstep: implement\nround: 1\nstatus: testing\n---\n`);
  await leaveReview(root, reviewSlice, ports, ctxFor(reviewSlice));
  assert.doesNotMatch(prompts[2], /Do not run the full test suite, full lint or build/);
});
test("a follow-up with its own worktree completes build and passes review on .harness/state.md", async () => {
  // Arrange: follow_up_of names a parent that has no worktree of its own here, so this slice's harness files are the plain ones.
  const { root, worktree, dir, slice } = makeQuickpressBuildSlice("ship", MARKERS.implementDone, "implement");
  writeQpPipeline(root);
  const statePath = join(dir, "state.md");
  writeFileSync(statePath, readFileSync(statePath, "utf8").replace("phase: build", "follow_up_of: parent\nphase: build"));
  const asSlice = (): FactorySlice => ({ ...slice, state: parseSliceState(frontmatter(readFileSync(statePath, "utf8"))) });
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastMessage: null } }) }),
      create: async () => ({ id: "x" }),
    },
    commit: async () => true,
    buildGate: async () => [],
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: [] } }) } } as unknown as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: [], sources: [] }),
      readAgentConfig: async () => ({ provider: "antigravity/gemini-4-neon" }),
    },
  };

  // Act + assert build: the builder's implement-done completes the seat and the slice moves to test.
  const built = await leaveBuild(root, asSlice(), ports, ctxFor(slice));
  assert.deepEqual(built, { kind: "advanced", slice: "s1", phase: "test" });

  // Act + assert review: a review-done written to .harness/state.md after test-done moves the slice past review.
  writeFileSync(join(worktree, ".harness", "state.md"), `# S\n\n## Status\n${MARKERS.reviewDone}\n\n## Review findings\n`);
  writeFileSync(join(worktree, ".harness", "story.md"), `---\nstep: review\nround: 1\nstatus: reviewing\n---\n`);
  writeFileSync(statePath, readFileSync(statePath, "utf8").replace("phase: test", "phase: review").replace("agent: b-1", "agent:"));
  const reviewed = await leaveReview(root, asSlice(), ports, ctxFor(slice));
  assert.deepEqual(reviewed, { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(frontmatter(readFileSync(statePath, "utf8")).phase, "ship");
});

test("leaveReview blocks a failed review after round 1 when the repo's tuning file sets reviewRounds: 1", async () => {
  // Arrange: a slice whose round-1 Review failed with a blocking finding; the worktree is the repo root, where the tuning file lives.
  const { root, worktree, dir, slice } = makeQuickpressBuildSlice("ship", MARKERS.reviewFailed, "review");
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    `# S\n\n## Status\n${MARKERS.reviewFailed}\n\n## Review findings\n- [ ] blocking: code.ts:1 — wrong — fix it\n`,
  );
  const statePath = join(dir, "state.md");
  writeFileSync(statePath, readFileSync(statePath, "utf8").replace("phase: build", "phase: review").replace("agent: b-1", "agent:"));
  const reviewSlice: FactorySlice = { ...slice, state: parseSliceState(frontmatter(readFileSync(statePath, "utf8"))) };
  setTuning(worktree, "reviewRounds", 1, "test", "2026-12-29T00:00:00Z");
  const created: string[] = [];
  const ports: TickPaseo = {
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: [] } }) } } as unknown as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: [], sources: [] }),
      readAgentConfig: async () => ({ provider: "antigravity/gemini-4-neon" }),
    },
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        created.push(spec.prompt);
        return { id: "r-1" };
      },
    },
    steer: async () => {},
  };

  // Act
  const result = await leaveReview(root, reviewSlice, ports, ctxFor(reviewSlice));

  // Assert: the slice blocks at the tuned limit and no fix round starts.
  assert.equal(result?.kind, "waiting");
  assert.equal(frontmatter(readFileSync(statePath, "utf8")).ready, "blocked");
  assert.deepEqual(created, []);
});
