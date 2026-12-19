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
  TEST_FAILED,
} from "./factory-phases";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { frontmatter } from "./harness-layout";
import { QUICKPRESS_REA_MISSION } from "./mission-models";
import type { TickPaseo } from "./factory-tick";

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