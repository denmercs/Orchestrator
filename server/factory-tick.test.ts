// size-ceiling: 3868
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { FALLBACK_AGENT_CONFIG, type AgentProfile } from "../shared/agent-runner";
import { branchName } from "../shared/naming";
import { MARKERS, readMarker } from "../shared/story-method";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { runnableSlices } from "../shared/factory";
import { namedStories, readFactory, sliceDir, storyKey, writeSliceState } from "./factory-layout";
import { missionHooks, QUICKPRESS_REA_MISSION } from "./mission-hooks";
import { MANAGER_MODELS, steerManager, type ManagerPaseo } from "./factory-manager";
import { buildContext, runFactoryTick, seatPrompt, type TickPaseo } from "./factory-tick";
import type { PromptAnswer, SeatPrompt } from "./factory-prompts";
import { UNDO_GUARD } from "./factory-phases";
import { writeFrontmatter } from "./harness-layout";
import { APPROVE_MESSAGE } from "./gate-actions";
import { createInitiativeLoop } from "./initiative-loop";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import type { PrStatus } from "./pr-checks";
import { RESTART_LINE } from "./story-steps";
import { UnresolvedMerge } from "./story-git";
import { readTuning, setTuning } from "./tuning";
import type { StoryWorkspaceCreate } from "../shared/loop-host";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { SKIP_NO_SYMLINKS, withHome } from "../test-support/platform.mjs";

// The loops here never read or write ~/.orchestrator's registry of started repos.
const loopRegistry = () => join(mkdtempSync(join(tmpdir(), "loop-registry-")), "initiative-loops.json");
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A factory with one slice in `build`; `state` is its state.md frontmatter beyond the worktree.
function setup(state: string, run = "on", phase = "build") {
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(worktree);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  // A manager with no model is never created, so the fixture names the repo default.
  put(join(home, "manager.md"), "---\nmodel: cursor/composer-2.5\n---\n");
  put(join(home, "missions", "m1", "mission.md"), "Outcome: one slice lands.\n");
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: ${run}\nworktree: ${worktree}\n${state}\n---\n`);
  return { root, worktree, stateFile: join(dir, "state.md") };
}

// Gives the slice a parent in the same mission that runs in the slice's own worktree, so it is a follow-up sharing that worktree.
function shareParentWorktree(ctx: { root: string; worktree: string }, parent = "s0") {
  put(join(sliceDir(ctx.root, "m1", parent), "state.md"), `---\nphase: done\nrun: off\nworktree: ${ctx.worktree}\n---\n`);
}

type Known = Record<
  string,
  {
    status: string;
    archivedAt?: string | null;
    attentionReason?: string | null;
    lastMessage?: string | null;
    labels?: Record<string, string>;
    lastUsage?: { totalCostUsd?: number } | null;
    pendingPermissions?: SeatPrompt[];
    lastError?: string | null;
  }
>;
// `stale` is a per-id queue of reads served before the real one: a snapshot, `null` (an empty answer) or an Error (a read that throws).
// `list` is the daemon's agent list; absent, the port has none.
type Reads = { stale?: Record<string, ({ status: string; archivedAt?: string | null } | null | Error)[]>; list?: { id: string; status: string; cwd?: string; archivedAt?: string | null; labels?: Record<string, string> }[] };

function fakePaseo(known: Known = {}, { stale = {}, list }: Reads = {}) {
  const created: { cwd: string; prompt: string; title: string; labels: Record<string, string>; config: unknown }[] = [];
  const commits: { cwd: string; message: string }[] = [];
  // The loop's host: a workspace create lands in <repoRoot>/made-wt, and the repo is a known project.
  const { host, workspaces, adopted } = fakeLoopHost([]);
  const worktrees: StoryWorkspaceCreate[] = [];
  const makeWorkspace = host.createStoryWorkspace;
  const projects = [{ projectId: "proj-other", projectRootPath: "/elsewhere" }];
  host.listProjects = async () => projects;
  const started: { workspace: string; title: string; labels: Record<string, string> }[] = [];
  const startOnHost = host.startStepAgent;
  host.startStepAgent = async (workspace, input) => {
    started.push({ workspace, title: input.title, labels: input.labels });
    return startOnHost(workspace, input);
  };
  host.createStoryWorkspace = async (input) => {
    worktrees.push(input);
    const made = await makeWorkspace(input);
    const directory = join(input.repoRoot, "made-wt");
    mkdirSync(directory, { recursive: true });
    return { id: made.id, directory };
  };
  const paseo: TickPaseo = {
    host,
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    commit: async (cwd, message) => {
      commits.push({ cwd, message });
      return true;
    },
    agents: {
      ref: (id) => ({
        refresh: async () => {
          const read = stale[id]?.length ? stale[id].shift() : undefined;
          if (read instanceof Error) throw read;
          if (read !== undefined) return read ? { agent: read } : null;
          return known[id] ? { agent: known[id] } : null;
        },
      }),
      create: async (request) => {
        created.push({ cwd: request.cwd, prompt: request.prompt, title: request.title, labels: request.labels, config: request.config });
        await new Promise((resolve) => setImmediate(resolve));
        const id = `new-${created.length}`;
        known[id] = { status: "running" };
        return { id };
      },
    },
  };
  if (list) paseo.agents.list = async () => ({ entries: list.map((agent) => ({ agent })) });
  return { paseo, created, started, worktrees, commits, workspaces, projects, adopted };
}

const field = (file: string, name: string) => readFileSync(file, "utf8").match(new RegExp(`^${name}: (.*)$`, "m"))?.[1];

test("a spec slice with an empty spec waits and changes nothing", async () => {
  const { root, stateFile } = setup("", "on", "spec");
  writeFileSync(join(sliceDir(root, "m1", "s1"), "spec.md"), "\n");
  const { paseo, created } = fakePaseo();
  const result = await runFactoryTick(root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(field(stateFile, "phase"), "spec");
  assert.equal(created.length, 0);
});

test("a written spec with design off goes to build and creates no design seat", async () => {
  const { root, stateFile } = setup("", "on", "spec");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(field(stateFile, "phase"), "build");
  assert.equal(created.length, 0);
});

test("a written spec with design on goes to design", async () => {
  const { root, stateFile } = setup("design: on", "on", "spec");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "advanced", slice: "s1", phase: "design" });
  assert.equal(field(stateFile, "phase"), "design");
  assert.equal(created.length, 0);
});

test("a spec slice with no worktree gets a workspace from the host, found through the repo's project", async () => {
  // Arrange: no worktree on record, and the repo is one of the host's projects.
  const { root, worktree, stateFile } = setup("", "on", "spec");
  rmSync(worktree, { recursive: true });
  const { paseo, worktrees, workspaces, projects } = fakePaseo();
  projects.push({ projectId: "proj-repo", projectRootPath: root });

  // Act
  assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");

  // Assert: one create, off origin/main in the repo's project; the slice records the workspace and its folder.
  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].repoRoot, root);
  assert.equal(worktrees[0].projectId, "proj-repo");
  assert.equal(worktrees[0].baseBranch, "origin/main");
  assert.match(worktrees[0].branchName, /s1/);
  assert.equal(field(stateFile, "workspace"), workspaces[0].id);
  assert.equal(field(stateFile, "worktree"), join(root, "made-wt"));
  assert.equal(field(stateFile, "phase"), "build");
  // The story file made in that folder carries the workspace too.
  assert.equal(field(field(stateFile, "story")!, "workspace"), workspaces[0].id);
});

// A spec slice with no worktree whose repo settings the test names: `missionRepo` goes in mission.md, `sliceRepo` in state.md.
function repoSetup(missionRepo: string, sliceRepo: string) {
  const { root, worktree, stateFile } = setup(sliceRepo ? `repo: ${sliceRepo}` : "", "on", "spec");
  rmSync(worktree, { recursive: true });
  if (missionRepo) put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nrepo: ${missionRepo}\n---\nOutcome: one slice lands.\n`);
  return { root, stateFile };
}

const gitRepo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "repo-")));
  roots.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
};

test("a mission's repo is where its new slice workspace is made, found through that repo's project", async () => {
  const other = gitRepo();
  const { root, stateFile } = repoSetup(other, "");
  const { paseo, worktrees, projects } = fakePaseo();
  projects.push({ projectId: "proj-other-repo", projectRootPath: other });

  assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");

  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].repoRoot, other);
  assert.equal(worktrees[0].projectId, "proj-other-repo");
  assert.equal(field(stateFile, "worktree"), join(other, "made-wt"));
});

test("a slice's own repo overrides its mission's repo", async () => {
  const missionRepo = gitRepo();
  const sliceRepo = gitRepo();
  const { root } = repoSetup(missionRepo, sliceRepo);
  const { paseo, worktrees } = fakePaseo();

  assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");

  assert.equal(worktrees.length, 1);
  assert.equal(worktrees[0].repoRoot, sliceRepo);
});

test("a ~ repo expands to the home folder", async () => {
  const home = gitRepo();
  const restoreHome = withHome(home);
  try {
    const { root } = repoSetup("~", "");
    const { paseo, worktrees } = fakePaseo();
    assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");
    assert.equal(worktrees[0].repoRoot, home);
  } finally {
    restoreHome();
  }
});

test("with no repo set anywhere the workspace is made from the factory root, as before", async () => {
  const { root } = repoSetup("", "");
  const { paseo, worktrees } = fakePaseo();

  assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");

  assert.equal(worktrees[0].repoRoot, root);
});

test("a slice whose manager wrote only worktree gets the folder adopted under the mission repo project", async () => {
  const product = gitRepo();
  const manual = join(product, "hplay-e5-s10-parent-report-card");
  mkdirSync(manual);
  const { root, stateFile } = repoSetup(product, "");
  writeFrontmatter(stateFile, { worktree: manual });
  const { paseo, worktrees, adopted, projects } = fakePaseo();
  projects.push({ projectId: "proj-hp", projectRootPath: product });

  assert.equal((await runFactoryTick(root, paseo)).kind, "advanced");

  assert.equal(worktrees.length, 0);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].directory, manual);
  assert.equal(adopted[0].projectId, "proj-hp");
  assert.equal(field(stateFile, "workspace"), "ws1");
  assert.equal(field(stateFile, "worktree"), manual);
});

for (const [name, repo, why] of [
  ["a folder that is not a git repo", () => mkdtempSync(join(tmpdir(), "plain-")), /not a git repo/],
  ["a path that does not exist", () => join(tmpdir(), "no-such-repo-folder"), /does not exist/],
  ["a relative path", () => "some/relative/path", /not an absolute or ~ path/],
] as const) {
  test(`${name} as the repo makes no workspace and tells the manager, with no fallback to the factory root`, async () => {
    const value = repo();
    roots.push(value);
    const { root, stateFile } = repoSetup(value, "");
    const { paseo, worktrees, workspaces } = fakePaseo();
    const steers: { line: string; mission?: string }[] = [];
    paseo.steer = async (line, mission) => {
      steers.push({ line, mission });
    };

    const result = await runFactoryTick(root, paseo);

    assert.equal(result.kind, "waiting");
    assert.equal(worktrees.length, 0);
    assert.equal(workspaces.length, 0);
    assert.equal(existsSync(field(stateFile, "worktree")!), false);
    assert.equal(field(stateFile, "workspace"), undefined);
    assert.equal(field(stateFile, "ready"), "blocked");
    assert.equal(steers.length, 1);
    assert.equal(steers[0].mission, "m1");
    assert.match(steers[0].line, /its repo cannot be used, so no workspace was made/);
    assert.match(steers[0].line, why);
  });
}

test("a slice's own invalid repo is not rescued by a valid mission repo", async () => {
  const good = gitRepo();
  const { root } = repoSetup(good, join(tmpdir(), "no-such-slice-repo"));
  const { paseo, worktrees } = fakePaseo();
  paseo.steer = async () => {};

  assert.equal((await runFactoryTick(root, paseo)).kind, "waiting");
  assert.equal(worktrees.length, 0);
});

test("a spec slice with no story gets <worktree>/.harness/story.md written from its spec", async () => {
  const { root, worktree, stateFile } = setup("", "on", "spec");
  const { paseo, worktrees } = fakePaseo();
  await runFactoryTick(root, paseo);
  const story = join(worktree, ".harness", "story.md");
  assert.equal(worktrees.length, 0);
  assert.equal(field(stateFile, "story"), story);
  assert.match(readFileSync(story, "utf8"), /Add the widget\./);
});

test("a spec slice that already has a story keeps it", async () => {
  const { root, stateFile } = setup("", "on", "spec");
  const story = join(root, "story.md");
  put(story, "---\nstatus: todo\n---\nMine.\n");
  writeFileSync(stateFile, readFileSync(stateFile, "utf8").replace("run: on", `run: on\nstory: ${story}`));
  await runFactoryTick(root, fakePaseo().paseo);
  assert.equal(field(stateFile, "story"), story);
  assert.match(readFileSync(story, "utf8"), /Mine\.\n$/);
  assert.equal(field(stateFile, "phase"), "build");
});

// A filed slice names its initiative story, which lives outside the worktree; the build step writes
// <worktree>/.harness/state.md, so the folder must exist even when no story.md is written there.
test("a spec slice that already has a story still gets its worktree's .harness folder", async () => {
  // Arrange: a spec slice naming a story outside its worktree.
  const { root, worktree, stateFile } = setup("", "on", "spec");
  const story = join(root, "story.md");
  put(story, "---\nstatus: todo\n---\nMine.\n");
  writeFileSync(stateFile, readFileSync(stateFile, "utf8").replace("run: on", `run: on\nstory: ${story}`));
  // Act
  await runFactoryTick(root, fakePaseo().paseo);
  // Assert: the folder the build step writes into exists.
  assert.equal(field(stateFile, "phase"), "build");
  assert.ok(existsSync(join(worktree, ".harness")));
});

const writeDesign = (root: string, text: string) => writeFileSync(join(sliceDir(root, "m1", "s1"), "design.md"), text);

test("a design slice waits while design.md is empty, whether its seat is idle or mid-turn", async () => {
  for (const status of ["running", "initializing"]) {
    const { root, stateFile } = setup("agent: d-1", "on", "design");
    writeDesign(root, "\n");
    const { paseo, created } = fakePaseo({ "d-1": { status } });
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "d-1" });
    assert.equal(field(stateFile, "phase"), "design");
    assert.equal(created.length, 0);
  }
  const { root, stateFile } = setup("agent: d-1", "on", "design");
  writeDesign(root, "\n");
  const { paseo, created } = fakePaseo({ "d-1": { status: "idle", labels: { kind: "factory-seat", seat: "design", "factory-slice": "s1", "factory-mission": "m1" } } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(field(stateFile, "phase"), "design");
  assert.equal(created.length, 1);
});

test("a design slice waits while its seat is mid-turn, even with design.md written", async () => {
  for (const status of ["running", "initializing"]) {
    const { root, stateFile } = setup("agent: d-1", "on", "design");
    writeDesign(root, "Use a queue.\n");
    const { paseo } = fakePaseo({ "d-1": { status } });
    assert.equal((await runFactoryTick(root, paseo)).kind, "alive");
    assert.equal(field(stateFile, "phase"), "design");
  }
});

test("a design slice goes to build once design.md is written and the turn has ended", async () => {
  const { root, stateFile } = setup("agent: d-1", "on", "design");
  writeDesign(root, "Use a queue.\n");
  const { paseo, created } = fakePaseo({ "d-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(field(stateFile, "phase"), "build");
  assert.equal(field(stateFile, "agent"), undefined);
  assert.equal(field(stateFile, "seat"), undefined);
  assert.equal(created.length, 0);
});

test("after design the live design agent is not read as the builder, even when the handle can't run steps", async () => {
  const { root, stateFile } = setup("agent: d-1\nseat: design", "on", "design");
  writeDesign(root, "Use a queue.\n");
  const { paseo, created } = fakePaseo({ "d-1": { status: "idle" } });
  delete paseo.steps;
  await runFactoryTick(root, paseo);
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(field(stateFile, "seat"), "builder");
});

test("the builder's story context carries the design, and none when there isn't one", () => {
  const { root } = setup("", "on", "build");
  writeDesign(root, "Use a queue.\n");
  const slice = readFactory(root).missions[0].slices[0];
  const ctx = buildContext(slice);
  assert.match(ctx.body, /Add the widget\./);
  assert.match(ctx.body, /Design/);
  assert.match(ctx.body, /Use a queue\./);
  assert.doesNotMatch(buildContext({ ...slice, design: "" }).body, /Design/);
});

test("a slice without run: on stays idle", async () => {
  const { root } = setup("agent: dead-1", "off");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "idle" });
  assert.equal(created.length, 0);
});

test("a missing factory is an idle tick", async () => {
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  roots.push(root);
  assert.deepEqual(await runFactoryTick(root, fakePaseo().paseo), { kind: "idle" });
});

test("a build slice whose agent is dead gets one builder in its worktree, with the spec and refocus", async () => {
  const { root, worktree, stateFile } = setup("agent: dead-1\nattempt: 1");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const result = await runFactoryTick(root, paseo);
  assert.deepEqual(result, { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, worktree);
  assert.match(created[0].prompt, /Add the widget\./);
  assert.match(created[0].prompt, /Outcome: one slice lands\./);
  assert.match(created[0].prompt, /Ship the thing\./);
  assert.match(created[0].prompt, /still serve/);
  const state = readFileSync(stateFile, "utf8");
  assert.match(state, /agent: new-1/);
  assert.match(state, /attempt: 2/);
  assert.match(state, /seat: builder/);
});

// Moves the fixture's slice from `m1` (no hooks) to the first registered mission, keeping its state and spec.
function underFirstMission(root: string) {
  const mission = QUICKPRESS_REA_MISSION;
  put(join(root, ".harness", "factory", "missions", mission, "mission.md"), "Outcome: one slice lands.\n");
  // This mission takes its seat models from its own pipeline.json.
  put(
    join(root, ".harness", "factory", "missions", mission, "pipeline.json"),
    JSON.stringify({ steps: { implement: { provider: "antigravity/gemini-helium", modeId: "full-access" } }, seats: {} }),
  );
  mkdirSync(join(sliceDir(root, mission, "s1"), ".."), { recursive: true });
  renameSync(sliceDir(root, "m1", "s1"), sliceDir(root, mission, "s1"));
  // The mission's REA gate would otherwise hold every non-scout slice.
  const spec = join(sliceDir(root, mission, "s1"), "spec.md");
  writeFileSync(spec, `${readFileSync(spec, "utf8")}\nNo REA scout.\n`);
  return sliceDir(root, mission, "s1");
}

test("a mission with no hooks starts its builder with no worktree setup", async () => {
  const { root, worktree } = setup("agent: dead-1\nattempt: 1");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  assert.equal(missionHooks("m1"), null);
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  // A registered mission's setup writes .orchestrator into the worktree; this one has no setup to run.
  assert.equal(existsSync(join(worktree, ".orchestrator")), false);
});

test("the first mission's builder restart runs its worktree setup, the positive twin of the no-hooks case", async () => {
  const { root, worktree } = setup("agent: dead-1\nattempt: 1");
  underFirstMission(root);
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(existsSync(join(worktree, ".orchestrator")), true);
});

test("a first-mission slice leaving spec with a throwing setup waits, naming what the setup does", async () => {
  const { root, worktree } = setup("", "on", "spec");
  const dir = underFirstMission(root);
  // A file where the setup wants a folder makes it throw.
  writeFileSync(join(worktree, ".orchestrator"), "");
  const { paseo } = fakePaseo();
  const result = await runFactoryTick(root, paseo);
  assert.equal(result.kind, "waiting");
  const why = result.kind === "waiting" ? result.why : "";
  assert.ok(why.includes(`worktree setup (${missionHooks(QUICKPRESS_REA_MISSION)?.setupWhat}) failed or is still running`), why);
  assert.match(readFileSync(join(dir, "state.md"), "utf8"), /^phase: spec$/m);
});

test("a first-mission slice in test waits on the QA cap hold and otherwise starts QA and counts the spawn", async () => {
  const held = testSlice("implement-done", "");
  const heldDir = underFirstMission(held.ctx.root);
  writeFileSync(join(heldDir, "state.md"), readFileSync(join(heldDir, "state.md"), "utf8").replace(/\n---\n$/, "\nqa_cap_hold: on\n---\n"));
  const a = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(held.ctx.root, a.paseo)).kind, "waiting");
  assert.equal(a.created.length, 0);

  const open = testSlice("implement-done", "");
  const openDir = underFirstMission(open.ctx.root);
  const b = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(open.ctx.root, b.paseo)).kind, "restarted");
  assert.equal(b.created.length, 1);
  assert.equal(b.created[0].labels.seat, "qa");
  assert.match(readFileSync(join(openDir, "state.md"), "utf8"), /^qa_spawns: 1$/m);
});

test("a mission whose worktree setup throws waits, naming what the setup does and not the repo", async () => {
  const { root, worktree } = setup("agent: dead-1\nattempt: 1");
  const mission = QUICKPRESS_REA_MISSION;
  const dir = sliceDir(root, mission, "s1");
  put(join(root, ".harness", "factory", "missions", mission, "mission.md"), "Outcome: one slice lands.\n");
  put(join(dir, "spec.md"), "Add the widget. No REA scout.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nagent: dead-1\nattempt: 1\n---\n`);
  rmSync(sliceDir(root, "m1", "s1"), { recursive: true });
  // A file where the setup wants a folder makes it throw.
  writeFileSync(join(worktree, ".orchestrator"), "");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const result = await runFactoryTick(root, paseo);
  assert.equal(result.kind, "waiting");
  const why = result.kind === "waiting" ? result.why : "";
  assert.ok(why.includes(`(${missionHooks(mission)?.setupWhat})`), why);
  assert.doesNotMatch(why, /quickpress/i);
  assert.equal(created.length, 0);
});

test("a live agent is left alone only while its turn is in progress", async () => {
  for (const status of ["running", "initializing"]) {
    const { root } = setup("agent: live-1");
    const { paseo, created } = fakePaseo({ "live-1": { status } });
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "live-1" });
    assert.equal(created.length, 0);
  }
  const { root } = setup("agent: live-1");
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1" } } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
});

test("a first read that is empty still leads to a respawn when the agent is idle", async () => {
  const { root } = setup("agent: live-1");
  const { paseo, created } = fakePaseo({}, { stale: { "live-1": [null] } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
});

test("a first read that is dead and a second that throws waits for the next tick", async () => {
  const { root } = setup("agent: live-1");
  const { paseo, created } = fakePaseo({ "live-1": { status: "idle" } }, { stale: { "live-1": [null, new Error("daemon down")] } });
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "live-1" });
  assert.equal(created.length, 0);
});

test("an agent both reads call dead but the agent list shows running is left alone", async () => {
  const { root } = setup("agent: live-1");
  const { paseo, created } = fakePaseo({}, { list: [{ id: "live-1", status: "running" }] });
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "live-1" });
  assert.equal(created.length, 0);
});

test("an agent both reads call dead is replaced when the agent list has it archived or not at all", async () => {
  for (const list of [[{ id: "live-1", status: "idle", archivedAt: "2026-11-01" }], [{ id: "other", status: "running" }]]) {
    const { root } = setup("agent: live-1");
    const { paseo, created } = fakePaseo({}, { list });
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created.length, 1);
  }
});

test("an archived or missing agent is replaced", async () => {
  const gone: Record<string, { status: string; archivedAt?: string }>[] = [{ "a-1": { status: "idle", archivedAt: "2026-11-01" } }, { other: { status: "idle" } }];
  for (const known of gone) {
    const { root } = setup("agent: a-1");
    const { paseo, created } = fakePaseo(known);
    assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
  }
});

test("two ticks at once give a dead builder exactly one replacement", async () => {
  const { root } = setup("agent: dead-1");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "closed" } });
  await Promise.all([runFactoryTick(root, paseo), runFactoryTick(root, paseo)]);
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 1);
});

test("the tick leaves a story the loop's live session still supervises", async () => {
  const { root } = setup("agent: dead-1\nstory: STORY");
  const story = join(root, "story.md");
  put(story, "---\nstatus: implementing\nagent: loop-1\n---\n");
  const stateFile = join(sliceDir(root, "m1", "s1"), "state.md");
  writeFileSync(stateFile, readFileSync(stateFile, "utf8").replace("STORY", story));
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" }, "loop-1": { status: "running" } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "waiting");
  assert.equal(created.length, 0);
});

test("a loop session whose first read is empty still supervises its story, in seat supervision and in build", async () => {
  for (const steps of [false, true]) {
    const { root } = setup("agent: dead-1\nstory: STORY");
    const story = join(root, "story.md");
    put(story, "---\nstatus: implementing\nagent: loop-1\n---\n");
    const stateFile = join(sliceDir(root, "m1", "s1"), "state.md");
    writeFileSync(stateFile, readFileSync(stateFile, "utf8").replace("STORY", story));
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error" }, "loop-1": { status: "running" } }, { stale: { "loop-1": [null] } });
    if (!steps) delete paseo.steps;
    assert.equal((await runFactoryTick(root, paseo)).kind, "waiting");
    assert.equal(created.length, 0);
  }
});

test("namedStories lists the story files slices name, so the loop skips them", () => {
  const { root } = setup("story: /x/y/story.md");
  assert.deepEqual([...namedStories(root)], [resolve("/x/y/story.md")]);
});

test("a run: on pipeline: external spec slice with a written spec is left alone", async () => {
  // Arrange: the same slice unmarked would advance to build (see the control below)
  const { root, stateFile } = setup("pipeline: external", "on", "spec");
  const { paseo, created } = fakePaseo();
  // Act and assert: an outside pipeline's slice is never advanced or given a seat by the factory
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "idle" });
  assert.equal(field(stateFile, "phase"), "spec");
  assert.equal(created.length, 0);
  // Control: without the mark the factory moves it on
  const control = setup("", "on", "spec");
  assert.equal((await runFactoryTick(control.root, fakePaseo().paseo)).kind, "advanced");
});

test("a pipeline: external build slice whose agent is archived or gone is not restarted", async () => {
  const cases: Known[] = [{ "b-1": { status: "idle", archivedAt: "2026-11-01" } }, { other: { status: "idle" } }];
  for (const known of cases) {
    // Arrange: the restart case from "an archived or missing agent is replaced", but marked external
    const { root } = setup("agent: b-1\npipeline: external");
    const { paseo, created } = fakePaseo(known);
    // Act and assert
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "idle" });
    assert.equal(created.length, 0);
    // Control: the same slice unmarked is restarted
    const control = setup("agent: b-1");
    const again = fakePaseo(known);
    await runFactoryTick(control.root, again.paseo);
    assert.equal(again.created.length, 1);
  }
});

test("namedStories leaves out the story a pipeline: external slice names", () => {
  // Arrange: one slice names a story and is external; the control names another and is not
  const { root } = setup("story: /x/y/story.md\npipeline: external");
  const other = sliceDir(root, "m1", "s2");
  put(join(other, "state.md"), "---\nphase: build\nrun: on\nstory: /x/y/other.md\n---\n");
  // Act and assert: the outside pipeline keeps its story, the factory's own slice still claims its one
  assert.deepEqual([...namedStories(root)], [resolve("/x/y/other.md")]);
});

test("namedStories matches relative and symlinked story paths under any root", { skip: SKIP_NO_SYMLINKS }, () => {
  const { root } = setup("story: stories/story.md");
  const real = join(root, "stories", "story.md");
  put(real, "---\nstatus: todo\n---\n");
  const link = join(mkdtempSync(join(tmpdir(), "link-")), "story.md");
  symlinkSync(real, link);
  const named = namedStories(root);
  assert.ok(named.has(storyKey(real)));
  assert.ok(named.has(storyKey(link)));
  assert.ok(named.has(storyKey("stories/story.md", root)));
  assert.ok(!named.has(storyKey("stories/story.md", tmpdir())));
});

// A build slice's story file and the worktree's state.md, as the loop steps leave them.
function withStory(ctx: { root: string; worktree: string; stateFile: string }, story: string, marker: string, extra = "", file = join(ctx.root, "story.md")) {
  put(file, `---\ntitle: Widget\nstatus: todo\n${story}\n---\n\nAdd the widget.\n`);
  put(join(ctx.worktree, ".harness", "state.md"), `# S\n\n## Status\n${marker}\n${extra}`);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${file}\n`));
  return file;
}
const sliceLabels = (step: string, round = "1") => ({
  kind: "factory-seat",
  seat: "builder",
  "factory-slice": "s1",
  "factory-mission": "m1",
  "loop-initiative": "m1",
  "loop-story": "s1",
  "loop-step": step,
  "loop-round": round,
});
const cycles = (...done: boolean[]) => `\n## Cycles\n${done.map((d, i) => `- [${d ? "x" : " "}] Cycle ${i + 1} — part ${i + 1}`).join("\n")}\n`;

test("entering build launches Plan in the worktree with the slice's labels and records the agent", async () => {
  const ctx = setup("");
  const story = withStory(ctx, "", "todo");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, ctx.worktree);
  assert.deepEqual(created[0].labels, sliceLabels("plan"));
  assert.match(created[0].prompt, /Add the widget\./);
  assert.equal(field(story, "step"), "plan");
  assert.equal(field(story, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "phase"), "build");
});

// A story file with the loop's own id and title, named by slice s1.
function namedStory(ctx: { root: string; stateFile: string }, extra = "") {
  const file = join(ctx.root, "story.md");
  put(file, `---\nid: S8\ntitle: Factory start paths\nstatus: todo\n${extra}---\n\nAdd the widget.\n`);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${file}\n`));
}

describe("loop-style names", () => {
  test("a slice naming a story titles its Plan session, workspace and QA seat from the story's id and title", async () => {
    // Arrange: build slice naming the story.
    const build = setup("");
    namedStory(build);
    put(join(build.worktree, ".harness", "state.md"), "# S\n\n## Status\ntodo\n");
    const planned = fakePaseo();

    // Act + Assert: Plan carries the loop's title.
    await runFactoryTick(build.root, planned.paseo);
    assert.equal(planned.created[0].title, "🔁 S8 · Plan — Factory start paths");

    // Arrange: spec slice with no workspace yet.
    const spec = setup("", "on", "spec");
    rmSync(spec.worktree, { recursive: true });
    namedStory(spec);
    const made = fakePaseo();
    made.projects.push({ projectId: "proj-repo", projectRootPath: spec.root });

    // Act + Assert: the fresh workspace is titled from the story, the branch still from the slice id.
    await runFactoryTick(spec.root, made.paseo);
    assert.equal(made.worktrees[0].title, "🔁 S8 — Factory start paths");
    assert.equal(made.worktrees[0].branchName, branchName({ title: "s1" }));

    // Arrange: test slice with no QA agent yet.
    const qaCtx = setup("", "on", "test");
    namedStory(qaCtx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing\n");
    put(join(qaCtx.worktree, ".harness", "state.md"), `# S\n\n## Status\nimplement-done\n${cycles(true)}`);
    const qa = fakePaseo({ "i-1": { status: "idle" } });

    // Act + Assert: the QA seat is titled like a loop Test step.
    await runFactoryTick(qaCtx.root, qa.paseo);
    assert.equal(qa.created[0].labels.seat, "qa");
    assert.equal(qa.created[0].title, "🔁 S8 · Test — Factory start paths");
  });

  test("a slice with no story keeps its slice id in the workspace and QA seat titles", async () => {
    const spec = setup("", "on", "spec");
    rmSync(spec.worktree, { recursive: true });
    const made = fakePaseo();
    made.projects.push({ projectId: "proj-repo", projectRootPath: spec.root });
    await runFactoryTick(spec.root, made.paseo);
    assert.equal(made.worktrees[0].title, "🔁 s1");

    const { ctx } = testSlice("implement-done", "");
    const qa = fakePaseo({ "i-1": { status: "idle" } });
    await runFactoryTick(ctx.root, qa.paseo);
    assert.match(qa.created[0].title, /^🔁 s1 · Test/);
  });
});

test("a slice whose story lives in an initiative is labelled with that initiative and the story's id", async () => {
  const ctx = setup("");
  withStory(ctx, "id: S7", "todo", "", join(ctx.root, ".harness", "initiatives", "init-a", "phases", "1-x", "stories", "01-y.md"));
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created[0].labels["loop-initiative"], "init-a");
  assert.equal(created[0].labels["loop-story"], "S7");
  // The launcher path tags the seat with the story's phase folder, so its rows carry `phase`.
  assert.equal(created[0].labels["loop-phase"], "1-x");
});

test("a slice whose initiative story has no id is labelled with the mission and the slice", async () => {
  const ctx = setup("");
  withStory(ctx, "", "todo", "", join(ctx.root, ".harness", "initiatives", "init-a", "phases", "1-x", "stories", "01-y.md"));
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created[0].labels["loop-initiative"], "m1");
  assert.equal(created[0].labels["loop-story"], "s1");
  assert.equal(created[0].labels["loop-phase"], undefined);
});

test("a diagnose-track story starts with Diagnose, not Plan", async () => {
  const ctx = setup("");
  withStory(ctx, "track: diagnose", "todo");
  const { paseo, created } = fakePaseo();
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "diagnose");
});

test("plan-done with the planner's turn ended launches Implement round 1", async () => {
  const ctx = setup("agent: p-1");
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
  const { paseo, created } = fakePaseo({ "p-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(created[0].labels, { ...sliceLabels("implement"), "loop-cycles": "subagents" });
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(ctx.stateFile, "phase"), "build");
});

test("plan-done moves nothing while the planner is still mid-turn", async () => {
  for (const status of ["running", "initializing"]) {
    const ctx = setup("agent: p-1");
    const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
    const { paseo, created } = fakePaseo({ "p-1": { status } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
    assert.equal(created.length, 0);
    assert.equal(field(story, "step"), "plan");
  }
});

test("implement-done commits the work and moves the slice to test", async () => {
  const ctx = setup("agent: i-1");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(commits[0].cwd, ctx.worktree);
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 0);
});

describe("Implement as one parent with subagents", () => {
  test("a plan-done slice with three open cycles starts one parent session for all of them", async () => {
    const ctx = setup("agent: p-1");
    const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false, false, false));
    const { paseo, created } = fakePaseo({ "p-1": { status: "idle" } });
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "restarted");
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].labels, { ...sliceLabels("implement"), "loop-cycles": "subagents" });
    assert.equal(field(story, "cycles"), "subagents");
    assert.equal(field(ctx.stateFile, "agent"), "new-1");
  });

  test("a pass while the parent runs with cycles ticked keeps its agent, starts nothing and does not block", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-running", cycles(true, true, false));
    const { paseo, created, commits } = fakePaseo({ "i-1": { status: "running" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
    assert.equal(created.length, 0);
    assert.equal(commits.length, 0);
    assert.equal(field(ctx.stateFile, "agent"), "i-1");
    assert.equal(field(ctx.stateFile, "ready"), undefined);
  });

  test("the parent's implement-done commits once and moves to test, without a second session", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, true, true));
    const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind !== "advanced", true);
    assert.equal(commits.length, 1);
    assert.equal(created.filter((spec) => spec.labels["loop-step"] === "implement").length, 0);
  });

  test("a parent that says implement-done with a cycle unticked waits and commits nothing", async () => {
    const ctx = setup("agent: i-1");
    withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, false, true));
    const { paseo, commits } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "waiting");
    assert.equal(commits.length, 0);
  });

  test("a dead parent restarts as a parent with only the cycles still open", async () => {
    const ctx = setup("agent: i-1");
    const story = withStory(ctx, "step: implement\nround: 1\ncycles: subagents\nagent: i-1\nstatus: implementing", "implement-running", cycles(true, false, false));
    const { paseo, created } = fakePaseo({ "i-1": { status: "error" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
    assert.equal(created[0].labels["loop-cycles"], "subagents");
    assert.match(created[0].prompt, /Cycle 2/);
    assert.match(created[0].prompt, /Cycle 3/);
    assert.doesNotMatch(created[0].prompt, /Cycle 1 — part 1/);
    assert.equal(field(story, "cycles"), "subagents");
  });
});

test("implement-done with a cycle still open commits and launches the next Implement cycle", async () => {
  const ctx = setup("agent: i-1");
  const story = withStory(ctx, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true, false));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(commits.length, 1);
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "cycle"), "2");
  assert.equal(created[0].labels["loop-step"], "implement");
});

test("implement-done stays in build while the builder is mid-turn, and when its cycle was never ticked", async () => {
  const running = setup("agent: i-1");
  withStory(running, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(true));
  const a = fakePaseo({ "i-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.root, a.paseo)).kind, "alive");
  assert.equal(a.commits.length, 0);
  assert.equal(field(running.stateFile, "phase"), "build");

  const unticked = setup("agent: i-1");
  withStory(unticked, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(false));
  const b = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(unticked.root, b.paseo)).kind, "waiting");
  assert.equal(b.commits.length, 0);
  assert.equal(field(unticked.stateFile, "phase"), "build");
});

test("a dead build agent is relaunched on its current step with RESTART_LINE and the refocus", async () => {
  const ctx = setup("agent: i-1\nattempt: 1");
  const story = withStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created } = fakePaseo({ "i-1": { status: "error" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.ok(created[0].prompt.includes(RESTART_LINE));
  assert.match(created[0].prompt, /Outcome: one slice lands\./);
  assert.match(created[0].prompt, /Ship the thing\./);
  assert.match(created[0].prompt, /still serve/);
  assert.equal(field(story, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "attempt"), "2");
});

test("a build agent that reads error once and idle on the second read is stale and relaunched", async () => {
  const ctx = setup("agent: i-1\nattempt: 1");
  withStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { stale: { "i-1": [{ status: "error" }] } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(field(ctx.stateFile, "attempt"), "2");
});

// Adoption: the manager names a story already in flight on a slice that is still in `spec`. `withStory` seeds `status: todo`, so
// a story that brings its own status has that line dropped.
function adoptedStory(ctx: Parameters<typeof withStory>[0], story: string, marker: string, extra = "") {
  const file = withStory(ctx, story, marker, extra);
  if (/^status:/m.test(story)) writeFileSync(file, readFileSync(file, "utf8").replace("status: todo\n", ""));
  return file;
}
test("an adopted in-flight story with a dead agent maps to build, then the tick relaunches it once and never twice", async () => {
  const ctx = setup("agent: i-1\nattempt: 1", "on", "spec");
  const story = adoptedStory(ctx, "step: implement\nround: 2\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const known: Record<string, { status: string; labels?: Record<string, string> }> = { "i-1": { status: "error" } };
  const { paseo, created } = fakePaseo(known);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(created.length, 0);
  assert.equal(field(story, "status"), "implementing");
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.ok(created[0].prompt.includes(RESTART_LINE));
  known["new-1"] = { status: "running", labels: sliceLabels("implement", "2") };
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
  assert.equal(created.length, 1);
});

test("an adopted story's step picks the phase: reviewing goes to review, pr-open to ship keeping the slice's pr, and plan to build", async () => {
  const phaseOf = async (story: string, state = "") => {
    const ctx = setup(state, "on", "spec");
    adoptedStory(ctx, story, "todo");
    const { paseo, created } = fakePaseo();
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(created.length, 0);
    return { result, phase: field(ctx.stateFile, "phase"), pr: field(ctx.stateFile, "pr") };
  };
  assert.deepEqual(await phaseOf("step: review\nround: 1\nstatus: reviewing"), { result: { kind: "advanced", slice: "s1", phase: "review" }, phase: "review", pr: undefined });
  assert.equal((await phaseOf("step: plan\nround: 1\nstatus: planning")).phase, "build");
  assert.equal((await phaseOf("step: diagnose\nround: 1\nstatus: planning")).phase, "build");
  assert.deepEqual(await phaseOf("step: pr-open\npr: 12", "pr: 7"), { result: { kind: "advanced", slice: "s1", phase: "ship" }, phase: "ship", pr: "7" });
  assert.deepEqual(await phaseOf("step: pr\nstatus: pr-open\npr: 12"), { result: { kind: "advanced", slice: "s1", phase: "ship" }, phase: "ship", pr: "12" });
});

test("a named story with no step falls through to the normal spec handling", async () => {
  const ctx = setup("", "on", "spec");
  withStory(ctx, "", "todo");
  const { paseo } = fakePaseo();
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
});

test("an idle build agent on implement-running is relaunched on the same step", async () => {
  const ctx = setup("agent: i-1");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo, created, commits } = fakePaseo({ "i-1": { status: "idle", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1", "loop-step": "implement" } } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(commits.length, 0);
  assert.equal(created.length, 1);
});

// A plan turn that ended without plan-done, with a live idle planner, and the manager steers and approvals the tick sends.
function planGate(extra = "") {
  const ctx = setup(`agent: p-1\n${extra}`);
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-running", cycles(false));
  // withStory seeds `status: todo`; drop it so the story has the one status the gate rewrites.
  writeFileSync(story, readFileSync(story, "utf8").replace("status: todo\n", ""));
  const known = { "p-1": { status: "idle" } };
  const fake = fakePaseo(known);
  const steers: string[] = [];
  const sent: { agent: string; text: string }[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  // The approval wakes the planner, as it does for real.
  fake.paseo.send = async (agent, text) => {
    sent.push({ agent, text });
    known["p-1"].status = "running";
  };
  return { ctx, story, fake, steers, sent, known };
}

test("a plan turn that ends without plan-done sets awaiting-approval and steers the manager once over three passes", async () => {
  const { ctx, story, fake, steers, sent } = planGate();
  for (let pass = 0; pass < 3; pass++) assert.equal((await runFactoryTick(ctx.root, fake.paseo)).kind, "waiting");
  assert.equal(field(story, "status"), "awaiting-approval");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.equal(fake.created.length + sent.length, 0);
});

test("approve: plan sends APPROVE_MESSAGE to the planner once, clears the field and puts the story back to planning", async () => {
  const { ctx, story, fake, steers, sent } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  await runFactoryTick(ctx.root, fake.paseo);
  assert.deepEqual(sent, [{ agent: "p-1", text: APPROVE_MESSAGE }]);
  assert.equal(field(ctx.stateFile, "approve"), undefined);
  assert.equal(field(story, "status"), "planning");
  assert.equal(steers.length, 1);
});

test("an awaiting-approval plan without approve: plan sends nothing to the planner", async () => {
  const { ctx, fake, sent } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(sent.length, 0);
});

// A story the loop already parked as awaiting-approval, adopted by a slice with no manager yet: the steer goes through the real
// `steerManager` over fake agents, which creates the manager on the way.
function parkedPlan(steerResult: () => boolean = () => true) {
  const ctx = setup("agent: p-1", "on", "spec");
  const story = adoptedStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: awaiting-approval", "plan-running", cycles(false));
  const known: Record<string, { status: string }> = { "p-1": { status: "idle" } };
  const fake = fakePaseo(known);
  const managerSent: { id: string; text: string }[] = [];
  const managerCreated: string[] = [];
  const managerPaseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (known[id] ? { agent: known[id] } : null),
        send: async (text) => {
          managerSent.push({ id, text });
          return undefined;
        },
      }),
      create: async () => {
        const id = `mgr-${managerCreated.length + 1}`;
        managerCreated.push(id);
        known[id] = { status: "idle" };
        return { id };
      },
    },
  };
  fake.paseo.steer = async (line) => {
    const delivered = await steerManager(ctx.root, line, managerPaseo);
    return delivered && steerResult();
  };
  return { ctx, story, fake, managerSent, managerCreated };
}
const managerFile = (root: string) => join(root, ".harness", "factory", "manager.md");

test("a parked awaiting-approval story with no manager steers once through steerManager, creating the manager and recording steered: plan", async () => {
  const { ctx, fake, managerSent, managerCreated } = parkedPlan();
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  // The first pass adopts the story and the next ones reach the gate: one manager, one steer, remembered on the slice.
  assert.deepEqual(managerCreated, ["mgr-1"]);
  assert.equal(managerSent.length, 1);
  assert.match(managerSent[0].text, /s1/);
  assert.equal(managerSent[0].id, "mgr-1");
  assert.match(readFileSync(managerFile(ctx.root), "utf8"), /agent: mgr-1/);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
});

test("a plan-gate steer that is not delivered records nothing, so the next pass tries again", async () => {
  let deliver = false;
  const { ctx, fake, managerSent } = parkedPlan(() => deliver);
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), undefined);
  const attempts = managerSent.length;
  assert.ok(attempts >= 2);
  deliver = true;
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(managerSent.length, attempts + 1);
});

test("approving a plan keeps steered plan@agent and sets plan_approved", async () => {
  const { ctx, story, fake, managerSent } = parkedPlan();
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  fake.paseo.send = async () => undefined;
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  assert.equal(field(ctx.stateFile, "plan_approved"), "on");
  assert.equal(field(story, "status"), "planning");
  assert.equal(managerSent.length, 1);
});

test("after plan approval without plan-done the gate holds plan-marker instead of re-steering", async () => {
  const { ctx, story, fake, steers, known } = planGate();
  await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(field(ctx.stateFile, "steered"), "plan@p-1");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\napprove: plan\n"));
  await runFactoryTick(ctx.root, fake.paseo);
  writeFrontmatter(story, { status: "awaiting-approval" });
  known["p-1"].status = "idle";
  assert.equal(field(ctx.stateFile, "plan_approved"), "on");
  const result = await runFactoryTick(ctx.root, fake.paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(field(ctx.stateFile, "hold"), "plan-marker");
  assert.equal(steers.filter((line) => /waiting for approval/i.test(line)).length, 1);
});

test("follow-up build reads plan-done from shared harness and launches implement without plan steer", async () => {
  const ctx = setup("agent: p-1\nfollow_up_of: parent");
  shareParentWorktree(ctx, "parent");
  const isolated = join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md");
  mkdirSync(join(ctx.worktree, ".harness", "factory-slices", "s1"), { recursive: true });
  writeFileSync(isolated, "---\n---\n\n## Status\n\n");
  withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", MARKERS.planDone, cycles(false));
  const { paseo, created } = fakePaseo({});
  const steerLines: string[] = [];
  paseo.steer = async (line) => {
    steerLines.push(line);
  };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "implement");
  assert.equal(steerLines.length, 0);
});

test("phase test in state with story step implement starts QA, not another Implement seat", async () => {
  const ctx = setup("", "on", "test");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\nseat:\nagent:\n"));
  withStory(ctx, "step: implement\nround: 1\nstatus: testing", MARKERS.implementDone, "");
  put(join(sliceDir(ctx.root, "m1", "s1"), "proof.md"), "## build-done\n\nShipped at head.\n");
  const { paseo, created } = fakePaseo({});
  await runFactoryTick(ctx.root, paseo);
  assert.ok(!created.some((c) => c.labels["loop-step"] === "implement"), String(created.map((c) => c.labels["loop-step"])));
  if (created.length) assert.equal(created[0].labels.seat, "qa");
});

test("quickpress-rea auto-approves plan gate without waking planner when Plan section exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "tick-qp-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(worktree);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship.\n");
  put(join(home, "missions", "quickpress-rea", "mission.md"), `Outcome: qp.\nrepo: ${root}\n`);
  put(
    join(home, "missions", "quickpress-rea", "pipeline.json"),
    JSON.stringify({ steps: { implement: { provider: "antigravity/gemini-helium", modeId: "full-access" } }, seats: {} }),
  );
  const dir = sliceDir(root, "quickpress-rea", "s1");
  put(join(dir, "spec.md"), "Add.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nagent: p-1\n---\n`);
  const ctx = { root, worktree, stateFile: join(dir, "state.md") };
  const story = join(root, "story.md");
  put(story, "---\ntitle: Widget\nstep: plan\nround: 1\nagent: p-1\nstatus: planning\n---\n\n");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${story}\n`));
  put(join(worktree, ".harness", "state.md"), `## Status\n\n## Plan\n\n1. Do the thing.\n${cycles(false)}`);
  const fake = fakePaseo({ "p-1": { status: "idle" } });
  const steers: string[] = [];
  const sent: { agent: string; text: string }[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  fake.paseo.send = async (agent, text) => void sent.push({ agent, text });
  assert.equal((await runFactoryTick(ctx.root, fake.paseo)).kind, "restarted");
  assert.equal(steers.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(field(ctx.stateFile, "auto_approved"), "plan");
  assert.match(field(ctx.stateFile, "retired_agents") ?? "", /\bp-1\b/);
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0].labels["loop-step"], "implement");
});

// A slice in `test`, as the build left it: the story still says implementing, with the idle builder's agent on it.
// The QA seat (`q-1` when `qa` is set) writes its verdict on the worktree's `## Status`.
function testSlice(verdict: string, qa = "q-1") {
  const ctx = setup(qa ? `agent: ${qa}
seat: qa` : "", "on", "test");
  const story = withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", verdict, cycles(true));
  writeFileSync(join(sliceDir(ctx.root, "m1", "s1"), "spec.md"), "Add the widget.\n\nChecks: `npm test` passes and the widget renders.\n");
  return { ctx, story };
}
const writeProof = (root: string, text: string) => writeFileSync(join(sliceDir(root, "m1", "s1"), "proof.md"), text);

test("entering test starts the QA seat on the manager models, with the spec's checks and where to write its verdict", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.deepEqual(created[0].config, MANAGER_MODELS[0]);
  assert.match(created[0].prompt, /npm test` passes and the widget renders/);
  assert.match(created[0].prompt, /proof\.md/);
  assert.match(created[0].prompt, /\.harness\/state\.md/);
  assert.match(created[0].prompt, /test-done/);
  assert.match(created[0].prompt, /test-failed/);
  assert.equal(field(ctx.stateFile, "seat"), "qa");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
});

test("test-done with a filled proof.md and a finished turn moves the slice to review", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 0);
});

test("test-done waits while proof.md is empty or the QA seat is mid-turn", async () => {
  const empty = testSlice("test-done");
  writeProof(empty.ctx.root, "\n");
  const a = fakePaseo({ "q-1": { status: "idle" } });
  assert.equal((await runFactoryTick(empty.ctx.root, a.paseo)).kind, "waiting");
  assert.equal(field(empty.ctx.stateFile, "phase"), "test");

  const running = testSlice("test-done");
  writeProof(running.ctx.root, "All checks pass.\n");
  const b = fakePaseo({ "q-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.ctx.root, b.paseo)).kind, "alive");
  assert.equal(field(running.ctx.stateFile, "phase"), "test");
});

test("an idle QA seat with no verdict is nudged once and kept, and replaced only after the stall timeout", async () => {
  const { ctx } = testSlice("implement-done");
  writeProof(ctx.root, "All checks pass.\n");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  const sent: { id: string; text: string }[] = [];
  paseo.send = async (id, text) => void sent.push({ id, text });
  let clock = Date.parse("2026-12-05T20:00:00Z");
  paseo.now = () => clock;
  // Several passes inside the stall window: one nudge, no second Test seat, no attempt spent.
  for (let pass = 0; pass < 3; pass++) {
    clock += 60_000;
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "waiting");
    assert.match((result as { why: string }).why, /idle with no verdict/);
  }
  assert.equal(created.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "q-1");
  assert.match(sent[0].text, /\.harness\/state\.md/);
  assert.equal(field(ctx.stateFile, "agent"), "q-1");
  // Past the stall timeout the seat is replaced once, and the old agent is retired so nothing adopts it back.
  clock += 11 * 60_000;
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(created[0].labels["factory-phase"], "test");
  assert.equal(created[0].labels["loop-round"], "1");
  assert.equal(field(ctx.stateFile, "retired_agents"), "q-1");
});

// A QA seat agent for s1 as the daemon lists it.
const qaListed = (id: string, status = "idle", round = "1") => ({
  id,
  status,
  labels: { kind: "factory-seat", seat: "qa", slice: "s1", mission: "m1", "factory-phase": "test", "loop-round": round },
});

test("a live QA seat the daemon lists for the slice is adopted, so no second Test seat starts", async () => {
  for (const status of ["idle", "running"]) {
    const { ctx } = testSlice("implement-done", "");
    const { paseo, created } = fakePaseo({ "i-1": { status: "idle" }, "q-9": { status } }, { list: [qaListed("q-9", status)] });
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "q-9" });
    assert.equal(created.length, 0);
    assert.equal(field(ctx.stateFile, "agent"), "q-9");
    assert.equal(field(ctx.stateFile, "seat"), "qa");
  }
});

test("a retired, archived or other-round QA seat in the daemon's list is not adopted", async () => {
  const lists = [
    { list: [qaListed("q-9")], state: "retired_agents: q-9" },
    { list: [{ ...qaListed("q-9"), archivedAt: "2026-12-05" }], state: "" },
    { list: [qaListed("q-9", "idle", "2")], state: "" },
    { list: [{ ...qaListed("q-9"), labels: { ...qaListed("q-9").labels, slice: "s2" } }], state: "" },
  ];
  for (const { list, state } of lists) {
    const { ctx } = testSlice("implement-done", "");
    if (state) writeFrontmatter(ctx.stateFile, { retired_agents: "q-9" });
    const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { list });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
  }
});

test("two ticks at once start one QA seat", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  const results = await Promise.all([runFactoryTick(ctx.root, paseo), runFactoryTick(ctx.root, paseo)]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["idle", "restarted"]);
  assert.equal(created.length, 1);
});

test("a tick lock held by another live process stops the tick; a dead or old one is taken over and released", async () => {
  const { ctx } = testSlice("implement-done", "");
  const lock = join(ctx.root, ".harness", "factory", ".tick.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const held = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, held.paseo), { kind: "idle" });
  assert.equal(held.created.length, 0);

  for (const stale of [{ pid: 2 ** 22 + 7, at: new Date().toISOString() }, { pid: process.pid, at: "2026-01-01T00:00:00Z" }]) {
    writeFileSync(lock, JSON.stringify(stale));
    writeFrontmatter(ctx.stateFile, { agent: null, seat: null });
    const free = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, free.paseo)).kind, "restarted");
    assert.equal(free.created.length, 1);
    assert.equal(existsSync(lock), false);
  }
});

// A worktree that is a git repo with one commit; `commit` adds another and returns its sha.
function gitWorktree(worktree: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "factory@example.test");
  git("config", "user.name", "Factory Test");
  git("config", "commit.gpgsign", "false");
  const commit = (message: string) => {
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { commit };
}

test("a QA verdict on a head the branch has moved past is cleared and QA runs again on the current head", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  const seen = repo.commit("build round 1");
  writeFrontmatter(ctx.stateFile, { seat_head: seen });
  const now = repo.commit("a later commit on the slice branch");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, new RegExp(`covers ${seen.slice(0, 8)}.*head is ${now.slice(0, 8)}`));
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  assert.match(readFileSync(join(ctx.worktree, ".harness", "state.md"), "utf8"), /## Status\nimplement-done/);
  assert.equal(created.length, 0);
  // The next pass starts one QA seat, stamped with the current head.
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(field(ctx.stateFile, "seat_head"), now);
});

test("a QA verdict on the current head moves the slice to review", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { seat_head: repo.commit("build round 1") });
  const { paseo } = fakePaseo({ "q-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
});

const evidenceOn = (root: string) => put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nevidence_check: on\n---\nOutcome: one slice lands.\n");

// A slice back in test with no QA seat and no verdict on the worktree, whose state records QA's test-done for `recorded`.
function backInTest(recorded: (repo: ReturnType<typeof gitWorktree>) => string) {
  const { ctx } = testSlice("implement-done", "");
  writeProof(ctx.root, "All checks pass.\n");
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { verdict: "test-done", qa_verdict_head: recorded(repo) });
  return { ctx, repo };
}

test("evidence_check: same head, QA's test-done already recorded: no QA seat, the slice goes on to review", async () => {
  const { ctx } = backInTest((git) => git.commit("build round 1"));
  evidenceOn(ctx.root);
  const head = field(ctx.stateFile, "qa_verdict_head");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(created.length, 0, "no QA seat");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "qa_verdict_head"), head);
});

test("evidence_check: head changed since QA's test-done: QA runs again", async () => {
  const { ctx, repo } = backInTest((git) => git.commit("build round 1"));
  evidenceOn(ctx.root);
  repo.commit("a fix after QA passed");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
});

test("without evidence_check, QA runs again even on the head it already passed", async () => {
  const { ctx } = backInTest((git) => git.commit("build round 1"));
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
});

test("test-failed goes back to build as Implement round 2 with the failing checks in its prompt, never fix", async () => {
  const { ctx, story } = testSlice("test-failed\n- widget renders blank\nnpm test: 2 failing");
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" }, "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.match(created[0].prompt, /widget renders blank/);
  assert.match(created[0].prompt, /npm test: 2 failing/);
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(story, "round"), "2");
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
});

test("test-failed waits while the QA seat is mid-turn", async () => {
  const { ctx } = testSlice("test-failed\nwidget renders blank");
  const { paseo, created } = fakePaseo({ "q-1": { status: "running" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "alive");
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "phase"), "test");
});

// A slice in `review`. Entering: the QA seat is gone and the story still says implement. Otherwise the reviewer (`r-1`) is
// on it, and `findings` is what sits under `## Review findings` when it wrote its marker.
function reviewSlice(marker: string, { kind = "ship", entering = false, round = 1, reviewRound = 0, findings = "" } = {}) {
  const ctx = setup(`kind: ${kind}${entering ? "" : "\nagent: r-1\nseat: reviewer"}`, "on", "review");
  const story = entering
    ? withStory(ctx, `step: implement\nround: ${round}\nagent: i-1\nstatus: implementing`, marker, cycles(true))
    : withStory(ctx, `step: review\nround: ${round}\nagent: r-1\nstatus: reviewing${reviewRound ? `\nreview_round: ${reviewRound}` : ""}`, marker, `${cycles(true)}\n## Review findings\n${findings}\n`);
  return { ctx, story };
}
const OPEN = "- [ ] blocking: server/x.ts:1 — wrong — fix it";

test("entering review launches the loop's Review step with the slice's labels, as the reviewer", async () => {
  const { ctx, story } = reviewSlice("test-done", { entering: true });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, ctx.worktree);
  assert.deepEqual(created[0].labels, { ...sliceLabels("review"), seat: "reviewer" });
  assert.equal(field(story, "step"), "review");
  assert.equal(field(story, "round"), "1");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "seat"), "reviewer");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
});

test("a running reviewer whose story step was rewritten gets no second reviewer", async () => {
  const { ctx, story } = reviewSlice("review-running");
  writeFrontmatter(story, { step: "rea-scout" });
  const { paseo, created } = fakePaseo({ "r-1": { status: "running" } });
  for (let pass = 0; pass < 2; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "r-1" });
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "agent"), "r-1");
});

test("a review with open findings goes back to build as Implement round 2", async () => {
  const { ctx, story } = reviewSlice("review-done", { findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("implement", "2"));
  assert.equal(field(story, "step"), "implement");
  assert.equal(field(story, "round"), "2");
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
});

test("a clean review on a scout slice steers once over repeated passes, sets ready: review and opens no PR", async () => {
  const { ctx } = reviewSlice("review-done", { kind: "scout", findings: "- [x] blocking: server/x.ts:1 — wrong — fixed" });
  const { paseo, created, commits } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, null);
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.equal(ship.opened.length, 0);
  assert.match(steers[0], /s1/);
  assert.equal(field(ctx.stateFile, "ready"), "review");
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(created.length + commits.length, 0);
});

test("a clean review on a ship slice goes to ship, with no steer and no seat", async () => {
  const { ctx } = reviewSlice("review-done", { findings: "- [x] blocking: server/x.ts:1 — wrong — fixed" });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(field(ctx.stateFile, "ready"), undefined);
  assert.equal(created.length + steers.length, 0);
});

test("a review waits while the reviewer is mid-turn or has written no marker", async () => {
  const running = reviewSlice("review-done", { findings: OPEN });
  const a = fakePaseo({ "r-1": { status: "running" } });
  assert.equal((await runFactoryTick(running.ctx.root, a.paseo)).kind, "alive");
  assert.equal(a.created.length, 0);

  const idle = reviewSlice("review-running", { findings: OPEN });
  const b = fakePaseo({ "r-1": { status: "idle", labels: { kind: "factory-seat", seat: "reviewer", "factory-slice": "s1", "factory-mission": "m1", "loop-step": "review" } } });
  assert.equal((await runFactoryTick(idle.ctx.root, b.paseo)).kind, "restarted");
  assert.equal(field(idle.ctx.stateFile, "phase"), "review");
  assert.equal(b.created.length, 1);
});

// A follow-up slice (it reuses a parent's worktree): its own verdict file holds QA's test-done, and the loop's Review step
// wrote its verdict in the shared `.harness/state.md`, as the step prompt tells it to.
function followUpReview(kind: string, findings: string) {
  const { ctx, story } = reviewSlice("review-done", { kind, findings });
  writeFrontmatter(ctx.stateFile, { follow_up_of: "s0" });
  shareParentWorktree(ctx);
  put(join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md"), "# S\n\n## Status\ntest-done\n");
  writeProof(ctx.root, "All checks pass.\n");
  return { ctx, story };
}
const CLEAN = "- [x] blocking: server/x.ts:1 — wrong — fixed";

test("a follow-up scout's clean review-done is picked up: ready for the manager, with the reviewer seat cleared", async () => {
  const { ctx } = followUpReview("scout", CLEAN);
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "review");
  assert.equal(field(ctx.stateFile, "seat"), undefined);
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  assert.equal(steers.length, 1);
  assert.equal(created.length, 0);
});

test("a follow-up ship slice's clean review-done moves it to ship", async () => {
  const { ctx } = followUpReview("ship", CLEAN);
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(created.length, 0);
});

test("a follow-up's shared verdict file written before its seat started is not taken for that seat's verdict", async () => {
  const { ctx } = testSlice("test-done");
  writeProof(ctx.root, "All checks pass.\n");
  writeFrontmatter(ctx.stateFile, { follow_up_of: "s0", seat_started: new Date(Date.now() + 60 * 60_000).toISOString() });
  shareParentWorktree(ctx);
  put(join(ctx.worktree, ".harness", "factory-slices", "s1", "state.md"), "# S\n\n## Status\nimplement-done\n");
  const sent: string[] = [];
  const { paseo, created } = fakePaseo({ "q-1": { status: "idle" } });
  paseo.send = async (_id, text) => void sent.push(text);
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(created.length, 0);
  assert.match(sent[0], /\.harness\/factory-slices\/s1\/state\.md/);
});

test("evidence_check: a clean review records its head; same head with review-done recorded: no reviewer, on to ship", async () => {
  const done = reviewSlice("review-done", { findings: CLEAN });
  evidenceOn(done.ctx.root);
  const head = gitWorktree(done.ctx.worktree).commit("round 1");
  writeFrontmatter(done.ctx.stateFile, { seat_head: head });
  assert.deepEqual(await runFactoryTick(done.ctx.root, fakePaseo({ "r-1": { status: "idle" } }).paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(field(done.ctx.stateFile, "review_done_head"), head);

  // Back in review on that head (QA skipped on the same head): Review is not launched again.
  const { ctx } = reviewSlice("test-done", { entering: true });
  evidenceOn(ctx.root);
  writeFrontmatter(ctx.stateFile, { review_done_head: gitWorktree(ctx.worktree).commit("round 1") });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "ship" });
  assert.equal(created.length, 0, "no reviewer seat");
});

test("evidence_check: head changed since the clean review: Review runs again", async () => {
  const { ctx } = reviewSlice("test-done", { entering: true });
  evidenceOn(ctx.root);
  const repo = gitWorktree(ctx.worktree);
  writeFrontmatter(ctx.stateFile, { review_done_head: repo.commit("round 1") });
  repo.commit("a fix after the review");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "reviewer");
});

test("without evidence_check a clean review records no head and Review launches as before", async () => {
  const done = reviewSlice("review-done", { findings: CLEAN });
  writeFrontmatter(done.ctx.stateFile, { seat_head: gitWorktree(done.ctx.worktree).commit("round 1") });
  await runFactoryTick(done.ctx.root, fakePaseo({ "r-1": { status: "idle" } }).paseo);
  assert.equal(field(done.ctx.stateFile, "review_done_head"), undefined);
  const { ctx } = reviewSlice("test-done", { entering: true });
  writeFrontmatter(ctx.stateFile, { review_done_head: gitWorktree(ctx.worktree).commit("round 1") });
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
});

test("a review of a head the branch has moved past runs Review again on the current head", async () => {
  const { ctx } = reviewSlice("review-done", { findings: CLEAN });
  const repo = gitWorktree(ctx.worktree);
  const seen = repo.commit("round 1");
  writeFrontmatter(ctx.stateFile, { seat_head: seen });
  const now = repo.commit("a later commit on the slice branch");
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "reviewer");
  assert.equal(field(ctx.stateFile, "seat_head"), now);
  assert.equal(field(ctx.stateFile, "retired_agents"), "r-1");
  assert.equal(field(ctx.stateFile, "attempt"), "0");
});

test("a step launch waits while another seat agent the daemon runs for the slice is still at work", async () => {
  const { ctx } = reviewSlice("test-done", { entering: true });
  const list = [{ id: "r-7", status: "running", labels: { kind: "factory-seat", seat: "reviewer", "factory-slice": "s1", "factory-mission": "m1" } }];
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } }, { list });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /r-7 is still running/);
  assert.equal(created.length, 0);
});

test("a review still blocking at the round limit waits and moves nothing", async () => {
  const { ctx } = reviewSlice("review-done", { reviewRound: 3, findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /blocking/);
  assert.equal(field(ctx.stateFile, "phase"), "review");
  assert.equal(created.length, 0);
});

test("a dead reviewer is relaunched on Review in the same round with RESTART_LINE", async () => {
  const { ctx } = reviewSlice("review-running", { round: 2 });
  const { paseo, created } = fakePaseo({ "r-1": { status: "error" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.deepEqual(created[0].labels, { ...sliceLabels("review", "2"), seat: "reviewer" });
  assert.ok(created[0].prompt.includes(RESTART_LINE));
});

test("a reviewer that reads error once and idle on the second read is relaunched", async () => {
  const { ctx } = reviewSlice("review-running", { round: 2 });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } }, { stale: { "r-1": [{ status: "error" }] } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created.length, 1);
});

test("a restart of an Implement round after test-failed still lists the failing checks", async () => {
  const { ctx } = testSlice("test-failed\nwidget renders blank");
  const known: Record<string, { status: string }> = { "q-1": { status: "idle" }, "i-1": { status: "idle" } };
  const { paseo, created } = fakePaseo(known);
  await runFactoryTick(ctx.root, paseo);
  known["new-1"].status = "error";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 2);
  assert.ok(created[1].prompt.includes(RESTART_LINE));
  assert.match(created[1].prompt, /widget renders blank/);
});

// Fakes for the ship phase's git and gh ports. `pr.current` is what `prStatus` reports; the spies record every call.
function shipPorts(paseo: TickPaseo, current: PrStatus | null, opened: { number: number; url: string } | null = { number: 7, url: "https://example.test/pr/7" }) {
  const pr = { current };
  const spies = {
    opened: [] as { cwd: string; input: { id: string; branch: string; base: string; jira: boolean } }[],
    pushed: [] as { cwd: string; message: string }[],
    reports: [] as string[],
  };
  paseo.openPr = async (cwd, input) => {
    spies.opened.push({ cwd, input });
    return opened;
  };
  paseo.prStatus = async () => pr.current;
  paseo.failureReport = async (_cwd, failing) => {
    spies.reports.push(failing.map((check) => check.name).join(","));
    return `- ${failing.map((check) => check.name).join("\n- ")}\nlog: the widget test failed`;
  };
  paseo.push = async (cwd, message) => void spies.pushed.push({ cwd, message });
  return { ...spies, pr };
}
const prAt = (state: PrStatus["state"], headSha = "abc", failing: PrStatus["failing"] = []): PrStatus => ({ state, number: 7, url: "https://example.test/pr/7", headSha, failing });
const FAILED = [{ name: "ci / test", url: "https://example.test/run/1", runId: "1" }];

// A slice in `ship`: the reviewer is done and gone. With `pr` the PR is already open and `story` adds to the story's frontmatter.
function shipSlice({ pr = "", story = "", marker = "review-done", jira = "" } = {}) {
  const ctx = setup(`kind: ship${pr ? `\npr: ${pr}` : ""}${jira ? `\njira: ${jira}` : ""}`, "on", "ship");
  const file = withStory(ctx, `step: review\nround: 1\nstatus: ${pr ? "pr-open" : "reviewing"}${story ? `\n${story}` : ""}`, marker, `${cycles(true)}\n## Review findings\n- [x] blocking: server/x.ts:1 — wrong — fixed\n`);
  return { ctx, story: file };
}

test("entering ship opens the PR once over repeated passes and records it on the slice", async () => {
  const { ctx, story } = shipSlice();
  const { paseo, created } = fakePaseo();
  const ship = shipPorts(paseo, prAt("pending"));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(ship.opened[0].cwd, ctx.worktree);
  assert.equal(ship.opened[0].input.id, "s1");
  assert.match(ship.opened[0].input.branch, /s1/);
  assert.equal(ship.opened[0].input.base, "origin/main");
  assert.equal(field(ctx.stateFile, "pr"), "7");
  assert.equal(field(story, "status"), "pr-open");
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(created.length, 0);
});

test("a ship slice with a ticket key opens its PR under that key, and one without keeps its own id", async () => {
  const keyed = shipSlice({ jira: "ABC-1" });
  const fromStory = shipSlice({ story: "jira: ABC-2" });
  const plain = shipSlice();
  const opened = async (slice: { ctx: { root: string } }) => {
    const { paseo } = fakePaseo();
    const ship = shipPorts(paseo, prAt("pending"));
    await runFactoryTick(slice.ctx.root, paseo);
    return ship.opened.map((call) => [call.input.id, call.input.jira]);
  };
  assert.deepEqual(await opened(keyed), [["ABC-1", true]]);
  assert.deepEqual(await opened(fromStory), [["ABC-2", true]]);
  assert.deepEqual(await opened(plain), [["s1", false]]);
});

test("a PR that can't be opened waits and records no pr", async () => {
  const { ctx } = shipSlice();
  const { paseo } = fakePaseo();
  const ship = shipPorts(paseo, null);
  paseo.openPr = async () => {
    throw new Error("push rejected");
  };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /push rejected/);
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(ship.pushed.length, 0);
});

test("a half-resolved merge blocks the slice with one steer, and the round is not counted failed", async () => {
  const { ctx } = shipSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, null);
  paseo.openPr = async () => {
    throw new UnresolvedMerge("a merge is still in progress; unmerged files: a.txt");
  };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "pr"), undefined);
  assert.equal(field(ctx.stateFile, "failed_rounds"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /a\.txt/);
  assert.match(steers[0], /Finish or abort the merge/);
  assert.equal(ship.pushed.length, 0);
});

test("a Fix push refused for a half-resolved merge blocks the slice with one steer", async () => {
  const { ctx } = shipSlice({ pr: "7", marker: MARKERS.fixDone });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  paseo.push = async () => {
    throw new UnresolvedMerge("conflict markers in search.ts");
  };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "failed_rounds"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /search\.ts/);
});

test("a seat still working in the slice's worktree holds the PR until it is idle", async () => {
  const { ctx } = shipSlice();
  const seat = { id: "seat-1", status: "running", cwd: ctx.worktree };
  const { paseo } = fakePaseo({}, { list: [seat] });
  const ship = shipPorts(paseo, prAt("pending"));
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /seat is still working in its worktree \(seat-1\)/);
  assert.equal(ship.opened.length, 0);
  // The seat finishes: the next tick ships.
  seat.status = "idle";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(field(ctx.stateFile, "pr"), "7");
});

test("a seat whose cwd has a trailing slash still holds the PR", async () => {
  const { ctx } = shipSlice();
  const seat = { id: "seat-1", status: "running", cwd: `${ctx.worktree}/` };
  const { paseo } = fakePaseo({}, { list: [seat] });
  const ship = shipPorts(paseo, prAt("pending"));
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(ship.opened.length, 0);
});

test("a seat still working in the slice's worktree holds the CI fix push", async () => {
  const { ctx } = shipSlice({ pr: "7", marker: MARKERS.fixDone });
  const seat = { id: "seat-1", status: "initializing", cwd: ctx.worktree };
  const { paseo } = fakePaseo({}, { list: [seat, { id: "elsewhere", status: "running", cwd: "/elsewhere" }] });
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 0);
  seat.status = "idle";
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 1);
});

test("failing CI launches the Fix step once per failing head, with the failure report, as the builder", async () => {
  const { ctx, story } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, sliceLabels("fix"));
  assert.match(created[0].prompt, /ci \/ test/);
  assert.match(created[0].prompt, /the widget test failed/);
  assert.equal(field(story, "fixed_sha"), "abc");
  assert.equal(field(story, "fix_attempts"), "1");
  assert.equal(field(ctx.stateFile, "agent"), "new-1");
  assert.equal(field(ctx.stateFile, "phase"), "ship");
  assert.equal(ship.opened.length, 0);
});

test("a new failing head after a pushed fix launches Fix again, and the attempts limit stops it with one steer", async () => {
  const { ctx, story } = shipSlice({ pr: "7", story: "fixed_sha: abc\nfix_attempts: 2" });
  put(join(ctx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ maxFixes: 2 }));
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("failing", "def", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /still failing/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(field(story, "fix_attempts"), "2");
});

test("fix-done pushes the fix once and goes back to watching", async () => {
  const { ctx } = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-done\nFix the widget test" });
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const { paseo, created } = fakePaseo({ "f-1": { status: "idle" } });
  // CI still reports the old head until GitHub sees the push.
  const ship = shipPorts(paseo, prAt("failing", "abc", FAILED));
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.pushed.length, 1);
  assert.equal(ship.pushed[0].cwd, ctx.worktree);
  assert.match(ship.pushed[0].message, /Fix the widget test/);
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "agent"), undefined);
  // The new head fails too: the next Fix is attempt 2.
  ship.pr.current = prAt("failing", "def", FAILED);
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(ship.pushed.length, 1);
});

test("a running Fix agent is left alone, and a dead one is relaunched with RESTART_LINE", async () => {
  const running = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(running.ctx.stateFile, readFileSync(running.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const a = fakePaseo({ "f-1": { status: "running" } });
  const shipA = shipPorts(a.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(running.ctx.root, a.paseo)).kind, "alive");
  assert.equal(a.created.length + shipA.pushed.length, 0);

  const dead = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(dead.ctx.stateFile, readFileSync(dead.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const b = fakePaseo({ "f-1": { status: "error" } });
  shipPorts(b.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(dead.ctx.root, b.paseo)).kind, "restarted");
  assert.deepEqual(b.created[0].labels, sliceLabels("fix"));
  assert.ok(b.created[0].prompt.includes(RESTART_LINE));
});

test("a dead Fix agent under the first mission is not relaunched (keepDeadFix)", async () => {
  const dead = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(dead.ctx.stateFile, readFileSync(dead.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  underFirstMission(dead.ctx.root);
  const { paseo, created } = fakePaseo({ "f-1": { status: "error" } });
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  const result = await runFactoryTick(dead.ctx.root, paseo);
  assert.notEqual(result.kind, "restarted");
  assert.equal(created.length, 0);
});

test("a Fix agent that reads error once and idle on the second read is not relaunched", async () => {
  const stale = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(stale.ctx.stateFile, readFileSync(stale.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const c = fakePaseo({ "f-1": { status: "idle" } }, { stale: { "f-1": [{ status: "error" }] } });
  shipPorts(c.paseo, prAt("failing", "abc", FAILED));
  assert.equal((await runFactoryTick(stale.ctx.root, c.paseo)).kind, "waiting");
  assert.equal(c.created.length, 0);
});

test("a dead Fix agent is not confirmed while CI isn't failing", async () => {
  const stale = shipSlice({ pr: "7", story: "agent: f-1\nfixed_sha: abc\nfix_attempts: 1", marker: "fix-running" });
  writeFileSync(stale.ctx.stateFile, readFileSync(stale.ctx.stateFile, "utf8").replace("---\n", "---\nagent: f-1\n"));
  const queue = { "f-1": [{ status: "error" }, { status: "idle" }] };
  const c = fakePaseo({ "f-1": { status: "error" } }, { stale: queue });
  shipPorts(c.paseo, prAt("pending", "abc"));
  await runFactoryTick(stale.ctx.root, c.paseo);
  assert.equal(queue["f-1"].length, 1);
  assert.equal(c.created.length, 0);
});

test("pending CI waits and nothing is sent", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, prAt("pending"));
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "waiting");
  assert.equal(created.length + steers.length + ship.pushed.length + ship.opened.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

for (const autoMerge of [false, true]) {
  test(`green CI steers the manager once and sets ready: ci, never merging (autoMerge ${autoMerge})`, async () => {
    const { ctx } = shipSlice({ pr: "7" });
    put(join(ctx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ autoMerge }));
    const { paseo, created } = fakePaseo();
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    const ship = shipPorts(paseo, prAt("green"));
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    assert.equal(steers.length, 1);
    assert.match(steers[0], /s1/);
    assert.match(steers[0], /https:\/\/example\.test\/pr\/7/);
    assert.equal(field(ctx.stateFile, "ready"), "ci");
    assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
  });
}

test("a green PR that conflicts with its base steers the manager once, naming the conflict, and sets ready: ci", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, { ...prAt("green"), conflicting: true });
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /https:\/\/example\.test\/pr\/7/);
  assert.match(steers[0], /conflicts/);
  assert.doesNotMatch(steers[0], /CI is green/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("a failing PR that conflicts with its base steers once about the conflict, starts no Fix agent and sets ready: ci", async () => {
  const { ctx } = shipSlice({ pr: "7" });
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const ship = shipPorts(paseo, { ...prAt("failing"), conflicting: true });
  for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /conflicts/);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("after a fresh compact hands the story to the new agent, the next pass starts no second one", async () => {
  const ctx = setup("agent: a1\nattempt: 1");
  const story = withStory(ctx, "step: implement\nround: 1\nagent: a1\nstatus: implementing", "implement-running", cycles(false));
  // The compact archived a1; f1 is the live replacement, carrying a1's labels.
  const { paseo, created } = fakePaseo({ a1: { status: "closed", archivedAt: "now" }, f1: { status: "running" } });
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => ctx.root,
    undefined,
    loopRegistry(),
  );
  await initiative.handOver(sliceLabels("implement"), "a1", "f1");
  assert.equal(field(story, "agent"), "f1");
  assert.equal(field(ctx.stateFile, "agent"), "f1");

  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
});

// An adopted story whose loop agent is still the story's `agent`: the slice carries it over, so the tick reads that agent's turn.
test("an adopted story with a running loop agent gets no second agent, and its idle implement-done is committed and moves to test", async () => {
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing", "implement-running", cycles(true));
  const known: Record<string, { status: string }> = { "l-1": { status: "running" } };
  const { paseo, created, commits } = fakePaseo(known);
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "advanced");
  assert.equal(field(ctx.stateFile, "agent"), "l-1");
  assert.equal(field(ctx.stateFile, "seat"), "builder");
  for (let pass = 0; pass < 2; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "l-1" });
  known["l-1"].status = "idle";
  put(join(ctx.worktree, ".harness", "state.md"), `# S\n\n## Status\nimplement-done\n${cycles(true)}`);
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(created.length, 0);
});

test("an adopted reviewing story with a running reviewer gets no second Review agent", async () => {
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: review\nround: 1\nagent: r-9\nstatus: reviewing", "review-running", cycles(true));
  const { paseo, created } = fakePaseo({ "r-9": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "seat"), "reviewer");
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "alive", slice: "s1", agent: "r-9" });
  assert.equal(created.length, 0);
});

test("an adopted story with a Fix agent running on its open PR gets no second Fix agent", async () => {
  const ctx = setup("pr: 7\nkind: ship", "on", "spec");
  adoptedStory(ctx, "step: fix\nround: 1\nagent: f-9\nstatus: pr-open\npr: 7", "fix-running", `${cycles(true)}`);
  const { paseo, created } = fakePaseo({ "f-9": { status: "running" } });
  shipPorts(paseo, prAt("failing", "abc", FAILED));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "agent"), "f-9");
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 0);
});

test("an adopted story with no worktree line gets the slice's, so the context watch can find it", async () => {
  const ctx = setup("", "on", "spec");
  const story = adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing", "implement-running", cycles(false));
  const { paseo } = fakePaseo({ "l-1": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(story, "worktree"), ctx.worktree);
});

test("an adopted story keeps its workspace: the slice records the story's workspace when it has none", async () => {
  // The story was started in a Paseo workspace by the loop; the slice must keep seating agents there.
  const ctx = setup("", "on", "spec");
  adoptedStory(ctx, "step: implement\nround: 1\nagent: l-1\nstatus: implementing\nworkspace: wks_x", "implement-running", cycles(false));
  const { paseo } = fakePaseo({ "l-1": { status: "running" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "workspace"), "wks_x");
});

describe("a slice with a workspace seats its agents there", () => {
  // Arrange helper: the slice sits in Paseo workspace wks_x, so every seat must go through the host, never a bare cwd.
  const inWorkspace = (state: string) => `${state}\nworkspace: wks_x`;

  test("the build step starts through the host", async () => {
    const ctx = setup(inWorkspace("agent: p-1"), "on", "build");
    withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
    const { paseo, created, started, workspaces } = fakePaseo({ "p-1": { status: "idle" } });
    const result = await runFactoryTick(ctx.root, paseo);
    assert.equal(result.kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(field(ctx.stateFile, "agent"), (result as { agent: string }).agent);
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("the review step starts through the host", async () => {
    const { ctx } = reviewSlice("test-done", { entering: true });
    writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", "\nworkspace: wks_x\n---\n"));
    const { paseo, created, started, workspaces } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(started[0].labels.seat, "reviewer");
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("the QA seat starts through the host", async () => {
    const { ctx } = testSlice("implement-done", "");
    writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", "\nworkspace: wks_x\n---\n"));
    const { paseo, created, started, workspaces } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(started.length, 1);
    assert.equal(started[0].workspace, "wks_x");
    assert.equal(started[0].labels.seat, "qa");
    assert.equal(created.length, 0);
    assert.equal(workspaces.length, 0);
  });

  test("a slice with no workspace still starts through agents.create", async () => {
    const { ctx } = testSlice("implement-done", "");
    const { paseo, created, started } = fakePaseo({ "i-1": { status: "idle" } });
    assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
    assert.equal(created.length, 1);
    assert.equal(started.length, 0);
  });
});

test("a story the factory writes in spec carries its worktree, so the context watch owns the step and resume reads its state", async () => {
  const ctx = setup("", "on", "spec");
  const { paseo, started } = fakePaseo();
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  const story = field(ctx.stateFile, "story")!;
  assert.equal(field(story, "worktree"), ctx.worktree);
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => ctx.root,
    undefined,
    loopRegistry(),
  );
  assert.equal(started.length, 1);
  assert.equal(field(ctx.stateFile, "agent"), "n1");
  assert.equal(await initiative.stepActive(sliceLabels("plan"), "n1"), true);
});

test("a slice naming an existing todo story with no worktree line gets the slice's, so the context watch owns its Plan agent", async () => {
  const ctx = setup("", "on", "spec");
  const story = withStory(ctx, "", "todo");
  const { paseo, started } = fakePaseo();
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "worktree"), ctx.worktree);
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => ctx.root,
    undefined,
    loopRegistry(),
  );
  assert.equal(started.length, 1);
  assert.equal(field(ctx.stateFile, "agent"), "n1");
  assert.equal(await initiative.stepActive(sliceLabels("plan"), "n1"), true);
});

// A blocked slice tells the manager once and leaves the runnable set, so the next slice can run.
const blockedCases: [string, () => { ctx: ReturnType<typeof setup>; known: Record<string, { status: string }>; ports?: (paseo: TickPaseo) => void }][] = [
  [
    "an Implement cycle that finished without being ticked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: implement\nround: 1\ncycle: 1\nagent: i-1\nstatus: implementing", "implement-done", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "implement-blocked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-blocked", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "diagnose-blocked",
    () => {
      const ctx = setup("agent: i-1");
      withStory(ctx, "step: diagnose\nround: 1\nagent: i-1\nstatus: planning", "diagnose-blocked", cycles(false));
      return { ctx, known: { "i-1": { status: "idle" } } };
    },
  ],
  [
    "a review still blocking at the round limit",
    () => ({ ctx: reviewSlice("review-done", { reviewRound: 3, findings: OPEN }).ctx, known: { "r-1": { status: "idle" } } }),
  ],
  [
    "a PR closed without merging",
    () => {
      const { ctx } = shipSlice({ pr: "7" });
      return { ctx, known: {}, ports: (paseo) => void shipPorts(paseo, prAt("closed")) };
    },
  ],
];
for (const [name, build] of blockedCases) {
  test(`${name} steers the manager once and sets ready: blocked`, async () => {
    const { ctx, known, ports } = build();
    const { paseo, created } = fakePaseo(known);
    ports?.(paseo);
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    // A slice already at review round 3 also gets its one pending round 3 nudge; that isn't the block steer.
    const blocked = steers.filter((line) => !/reached review round 3/.test(line));
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /s1/);
    assert.equal(field(ctx.stateFile, "ready"), "blocked");
    assert.equal(created.length, 0);
    assert.equal(runnableSlices(readFactory(ctx.root)).length, 0);
  });
}

test("test-failed rounds don't use up the review-round budget", async () => {
  // Round 3 of the story is two QA failures and one review; the first review's findings still go back to build.
  const { ctx, story } = reviewSlice("review-done", { round: 3, findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  assert.equal((await runFactoryTick(ctx.root, paseo)).kind, "restarted");
  assert.deepEqual(created[0].labels, sliceLabels("implement", "4"));
  assert.equal(field(ctx.stateFile, "phase"), "build");
  assert.equal(field(story, "review_round"), "2");
});

test("review round 3 nudge: a review that fails at review round 2 steers once, before the implement launch", async () => {
  const log: string[] = [];
  const steers: string[] = [];
  const failReview = async (reviewRound: number, round: number) => {
    const { ctx, story } = reviewSlice("review-done", { reviewRound, round, findings: OPEN });
    const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
    const create = paseo.agents.create.bind(paseo.agents);
    paseo.agents.create = async (spec) => { log.push("launch"); return create(spec); };
    paseo.steer = async (line: string) => { steers.push(line); log.push("steer"); return true; };
    await runFactoryTick(ctx.root, paseo);
    return { ctx, story, created };
  };
  await failReview(1, 1);
  assert.equal(steers.length, 0);
  assert.deepEqual(log, ["launch"], "round 1's fail launches round 2 and says nothing");
  log.length = 0;
  const second = await failReview(2, 2);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /has reached review round 3/);
  assert.doesNotMatch(steers[0], /\$/);
  assert.deepEqual(log, ["steer", "launch"]);
  assert.equal(field(second.story, "review_round"), "3");
  assert.equal(field(second.story, "round_nudged"), "3");
  // QA failures raise the story's round without raising its review round, so a QA-only round 3 is quiet.
  const qaOnly = await failReview(1, 3);
  assert.equal(steers.length, 1);
  assert.equal(field(qaOnly.story, "round_nudged"), undefined);
  // Later ticks on a nudged story stay quiet.
  const { paseo: later } = fakePaseo({ "r-1": { status: "idle" } });
  later.steer = async (line: string) => { steers.push(line); return true; };
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(second.ctx.root, later);
  assert.equal(steers.length, 1);
});

// The slice's round 3 steer when its review fails at review round 2, with `cost` as the telemetry port and `story` as extra frontmatter.
async function nudgeWith(cost: TickPaseo["cost"], story: Record<string, string> = {}) {
  const { ctx } = reviewSlice("review-done", { reviewRound: 2, round: 2, findings: OPEN });
  if (Object.keys(story).length) writeFrontmatter(join(ctx.root, "story.md"), story);
  const { paseo } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line: string) => { steers.push(line); return true; };
  paseo.cost = cost;
  await runFactoryTick(ctx.root, paseo);
  return steers;
}
const costRow = (agentId: string, costUsd: number, story = "s1") => ({ at: "2026-01-01T00:00:00Z", agentId, provider: "claude", step: "implement", used: null, max: null, event: "turn" as const, initiative: "m1", story, costUsd });

test("review round 3 nudge: the slice's steer shows its spend against the cap, counting each agent's last cost", async () => {
  const rows = [costRow("a-1", 1), costRow("a-1", 1.2), costRow("a-2", 3), costRow("other", 9, "s2")];
  const [line] = await nudgeWith({ cap: () => 5, rows: () => rows });
  assert.match(line, /has reached review round 3, \$4\.20 of \$5 spent;/);
});

test("review round 3 nudge: the slice's own cost_cap_usd replaces the base cap", async () => {
  const [line] = await nudgeWith({ cap: () => 5, rows: () => [costRow("a-1", 4.2)] }, { cost_cap_usd: "10" });
  assert.match(line, /\$4\.20 of \$10 spent/);
});

test("review round 3 nudge: no matching cost rows leave the steer without spend", async () => {
  const [line] = await nudgeWith({ cap: () => 5, rows: () => [costRow("a-1", 4.2, "s2")] });
  assert.match(line, /has reached review round 3/);
  assert.doesNotMatch(line, /\$/);
});

test("review round 3 nudge: cost rows that fail to load still send the steer, without spend", async () => {
  const steers = await nudgeWith({ cap: () => 5, rows: () => Promise.reject(new Error("x")) });
  assert.equal(steers.length, 1);
  assert.match(steers[0], /has reached review round 3/);
  assert.doesNotMatch(steers[0], /\$/);
});

// Seat profiles on this repo's slices: the seat file's Claude profile, else its role's Claude tier, else MANAGER_MODELS.
const deep: AgentProfile = { id: "p_deep", name: "Deep", provider: "claude", model: "claude-opus-5-5" };
const fast: AgentProfile = { id: "p_fast", name: "Fast", provider: "claude", model: "claude-sonnet-5-5" };
const grok: AgentProfile = { id: "p_grok", name: "Grok", provider: "grok", model: "grok-code" };
const runner: AgentProfile = { id: "p_runner", name: "Runner", provider: "claude", model: "claude-haiku-4-5" };

const withProfiles = (paseo: TickPaseo, list: AgentProfile[]): TickPaseo => ({
  ...paseo,
  profiles: async () => ({ list, runnerProfileId: runner.id }),
});

const seatFile = (root: string, role: string, profile = "") =>
  put(join(root, ".harness", "factory", "seats", `${role}.md`), `---\n${profile ? `profile: ${profile}\n` : ""}---\nNotes.\n`);

test("a seat file's named Claude profile wins; another provider's is skipped for the role's Claude tier", async () => {
  for (const [named, expected] of [[deep.id, "claude/claude-opus-5-5"], [grok.id, "claude/claude-sonnet-5-5"]]) {
    const { root } = setup("agent: dead-1", "on", "test");
    seatFile(root, "qa", named);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
    await runFactoryTick(root, withProfiles(paseo, [deep, fast, grok, runner]));
    assert.deepEqual(created.map((item) => item.config), [{ provider: expected }]);
  }
});

test("a reviewer with no profile is created on the deep profile, and a QA seat on the fast one", async () => {
  const review = setup("agent: dead-1", "on", "review");
  const reviewing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(review.root, withProfiles(reviewing.paseo, [fast, deep, runner]));
  assert.deepEqual(reviewing.created.map((item) => item.config), [{ provider: "claude/claude-opus-5-5" }]);

  const qaSlice = setup("agent: dead-1", "on", "test");
  seatFile(qaSlice.root, "qa");
  const testing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(qaSlice.root, withProfiles(testing.paseo, [deep, fast, runner]));
  assert.deepEqual(testing.created.map((item) => item.config), [{ provider: "claude/claude-sonnet-5-5" }]);
});

test("with no matching profile, or no profiles port, a seat is created on MANAGER_MODELS[0]", async () => {
  const none = setup("agent: dead-1", "on", "test");
  const noMatch = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(none.root, withProfiles(noMatch.paseo, [runner]));
  assert.deepEqual(noMatch.created.map((item) => item.config), [MANAGER_MODELS[0]]);

  const bare = setup("agent: dead-1", "on", "test");
  const noPort = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(bare.root, noPort.paseo);
  assert.deepEqual(noPort.created.map((item) => item.config), [MANAGER_MODELS[0]]);

  const broken = setup("agent: dead-1", "on", "test");
  const failing = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(broken.root, { ...failing.paseo, profiles: async () => { throw new Error("config unreachable"); } });
  assert.deepEqual(failing.created.map((item) => item.config), [MANAGER_MODELS[0]]);
});

test("a failed create on the seat's profile falls back to MANAGER_MODELS, and the slice records that agent", async () => {
  const { root, stateFile } = setup("agent: dead-1", "on", "test");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const create = paseo.agents.create;
  const attempted: unknown[] = [];
  paseo.agents.create = async (request) => {
    attempted.push(request.config);
    if (request.config.provider === "claude/claude-sonnet-5-5") throw new Error("model unavailable");
    return create(request);
  };
  const result = await runFactoryTick(root, withProfiles(paseo, [deep, fast, runner]));
  assert.deepEqual(result, { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(attempted, [{ provider: "claude/claude-sonnet-5-5" }, MANAGER_MODELS[0]]);
  assert.deepEqual(created.map((item) => item.config), [MANAGER_MODELS[0]]);
  assert.match(readFileSync(stateFile, "utf8"), /agent: new-1/);
});

test("review round 3 nudge: a steer that returns false or throws stays pending and the next tick steers again", async () => {
  for (const failing of [async () => false, async () => Promise.reject(new Error("no manager"))]) {
    const { ctx, story } = reviewSlice("review-done", { reviewRound: 2, round: 2, findings: OPEN });
    const attempts: string[] = [];
    const { paseo } = fakePaseo({ "r-1": { status: "idle" } });
    paseo.steer = async (line: string) => {
      attempts.push(line);
      return failing();
    };
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 1);
    assert.equal(field(story, "round_nudged"), undefined);
    // Round 3's build is under way; the tick retries the nudge and it is still not delivered.
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 2);
    assert.equal(field(story, "round_nudged"), undefined);
    // The manager is back: the next tick delivers it, records it, and later ticks stay quiet.
    paseo.steer = async (line: string) => { attempts.push(line); return true; };
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 3);
    assert.equal(field(story, "round_nudged"), "3");
    await runFactoryTick(ctx.root, paseo);
    assert.equal(attempts.length, 3);
  }
});

// A build slice whose planner finished (plan-done, idle), with `cost` as the telemetry port and `planner` its session.
async function cappedBuild(cost: TickPaseo["cost"], planner: { status: string; lastUsage?: { totalCostUsd?: number } } = { status: "idle" }) {
  const ctx = setup("agent: p-1");
  const story = withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done", cycles(false));
  const fake = fakePaseo({ "p-1": planner });
  const steers: string[] = [];
  fake.paseo.steer = async (line) => void steers.push(line);
  fake.paseo.cost = cost;
  const result = await runFactoryTick(ctx.root, fake.paseo);
  const again = () => runFactoryTick(ctx.root, fake.paseo);
  return { ctx, story, steers, result, created: fake.created, again };
}

test("cost cap: a build slice at its cap with its turn ended steers once, blocks with block_kind cost-cap and launches nothing", async () => {
  const { ctx, story, steers, result, created } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  assert.equal(result.kind, "waiting");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.00 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a build slice just under its cap launches Implement as before", async () => {
  const { ctx, steers, created } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 4.99)] });
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: a running planner is not blocked even over the cap", async () => {
  const { ctx, steers, result } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 9)] }, { status: "running" });
  assert.equal(steers.length, 0);
  assert.equal(result.kind, "alive");
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: with no cost port the slice is not capped", async () => {
  const { ctx, steers, created } = await cappedBuild(undefined);
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: the slice agent's live cost counts with rows, even when that agent has no row yet", async () => {
  // $3 on another agent's row plus $2.50 live on the planner reaches the $5 cap.
  const { ctx, story, steers, created } = await cappedBuild(
    { cap: () => 5, rows: () => [costRow("a-0", 3)] },
    { status: "idle", lastUsage: { totalCostUsd: 2.5 } },
  );
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.50 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a cost reader that throws skips the check and the step launches", async () => {
  const { ctx, steers, created } = await cappedBuild(
    { cap: () => 5, rows: () => Promise.reject(new Error("x")) },
    { status: "idle", lastUsage: { totalCostUsd: 9 } },
  );
  assert.equal(created.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
});

test("cost cap: a slice left at ready blocked stays idle over two passes, with no steer and nothing launched", async () => {
  const { ctx, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  // The first pass blocked it with one steer; two more passes must neither steer nor launch.
  const second = await again();
  const third = await again();
  assert.equal(second.kind, "idle");
  assert.equal(third.kind, "idle");
  assert.equal(steers.length, 1);
  assert.equal(created.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
});

test("cost cap: clearing ready raises the cap by the base cap, removes block_kind and launches the step", async () => {
  const { ctx, story, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  writeFrontmatter(ctx.stateFile, { ready: null });
  await again();
  assert.equal(field(story, "cost_cap_usd"), "10");
  assert.equal(field(story, "block_kind"), undefined);
  assert.equal(created.length, 1);
  assert.equal(steers.length, 1);
});

test("cost cap: a cap the manager raised by hand is kept when ready is cleared, and the step launches", async () => {
  const { ctx, story, created, again } = await cappedBuild({ cap: () => 5, rows: () => [costRow("p-1", 5)] });
  writeFrontmatter(ctx.stateFile, { ready: null });
  writeFrontmatter(story, { cost_cap_usd: 20 });
  await again();
  assert.equal(field(story, "cost_cap_usd"), "20");
  assert.equal(field(story, "block_kind"), undefined);
  assert.equal(created.length, 1);
});

test("cost cap: the QA seat carries the slice's spend labels, so its spend counts toward the cap", async () => {
  const { ctx } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.seat, "qa");
  assert.equal(created[0].labels["loop-initiative"], "m1");
  assert.equal(created[0].labels["loop-story"], "s1");
});

test("the restarted QA seat of an initiative story carries its phase, and a loose story's carries none", async () => {
  // Arrange: the same slice twice, once with its story in phases/2-x of an initiative and once loose.
  const inInitiative = testSlice("implement-done", "");
  const story = join(inInitiative.ctx.root, ".harness", "initiatives", "init-a", "phases", "2-x", "stories", "01-y.md");
  // The spend key only names a phase for a story that has an id.
  put(story, readFileSync(inInitiative.story, "utf8").replace("---\n", "---\nid: S7\n"));
  writeFileSync(inInitiative.ctx.stateFile, readFileSync(inInitiative.ctx.stateFile, "utf8").replace(inInitiative.story, story));
  const loose = testSlice("implement-done", "");
  // Act
  const a = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(inInitiative.ctx.root, a.paseo);
  const b = fakePaseo({ "i-1": { status: "idle" } });
  await runFactoryTick(loose.ctx.root, b.paseo);
  // Assert: the restart path labels the seat like the launcher does.
  assert.equal(a.created[0].labels.seat, "qa");
  assert.equal(a.created[0].labels["loop-phase"], "2-x");
  assert.equal(b.created[0].labels.seat, "qa");
  assert.equal(b.created[0].labels["loop-phase"], undefined);
});

test("cost cap: a ship slice over its cap is not blocked", async () => {
  const { ctx, story } = shipSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("p-1", 9)] };
  const ship = shipPorts(paseo, prAt("pending"));
  await runFactoryTick(ctx.root, paseo);
  assert.equal(ship.opened.length, 1);
  assert.equal(steers.length, 0);
  assert.equal(field(ctx.stateFile, "ready"), undefined);
  assert.equal(field(story, "block_kind"), undefined);
});

test("cost cap: a review slice at its cap with its turn ended steers once, blocks and launches nothing", async () => {
  const { ctx, story } = reviewSlice("review-done", { findings: OPEN });
  const { paseo, created } = fakePaseo({ "r-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("r-1", 5)] };
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(result.kind, "waiting");
  assert.equal(steers.length, 1);
  assert.match(steers[0], /cost cap \(\$5\.00 of \$5\)/);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: a test slice entering QA at its cap blocks and launches no seat", async () => {
  const { ctx, story } = testSlice("implement-done", "");
  const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  paseo.cost = { cap: () => 5, rows: () => [costRow("i-1", 5)] };
  await runFactoryTick(ctx.root, paseo); // build hands over to test
  await runFactoryTick(ctx.root, paseo);
  assert.equal(steers.length, 1);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(story, "block_kind"), "cost-cap");
  assert.equal(created.length, 0);
});

test("cost cap: after ready is cleared, a cost reader that throws keeps the slice waiting and the raise happens once it reads", async () => {
  const rows = [costRow("p-1", 5)];
  let broken = false;
  const { ctx, story, steers, created, again } = await cappedBuild({ cap: () => 5, rows: () => (broken ? Promise.reject(new Error("x")) : rows) });
  writeFrontmatter(ctx.stateFile, { ready: null });
  broken = true;
  const waiting = await again();
  assert.equal(waiting.kind, "waiting");
  assert.equal(created.length, 0);
  assert.equal(field(story, "block_kind"), "cost-cap");
  broken = false;
  await again();
  assert.equal(field(story, "cost_cap_usd"), "10");
  assert.equal(created.length, 1);
  assert.equal(steers.length, 1);
});

// A second slice beside setup's s1, in the same mission; `state` is its state.md frontmatter beyond the phase and run.
function addSlice(root: string, id: string, state: string, phase = "spec") {
  const dir = sliceDir(root, "m1", id);
  put(join(dir, "spec.md"), `Do ${id}.\n`);
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: on\n${state}\n---\n`);
  return join(dir, "state.md");
}

// A fake whose worktrees land in <cwd>/wt-<slug>, so two slices get two folders; the shared fake always makes made-wt.
function perSlicePaseo(known: Parameters<typeof fakePaseo>[0] = {}) {
  const fake = fakePaseo(known);
  const slugs: string[] = [];
  const made = fake.paseo.host!.createStoryWorkspace;
  fake.paseo.host!.createStoryWorkspace = async (input) => {
    slugs.push(input.worktreeSlug);
    const workspace = await made(input);
    const directory = join(input.repoRoot, `wt-${input.worktreeSlug}`);
    mkdirSync(directory, { recursive: true });
    return { id: workspace.id, directory };
  };
  delete fake.paseo.steps;
  return { ...fake, slugs };
}

test("two independent spec slices each get their own worktree, then their own seat agent in it", async () => {
  // Arrange: s1 and s2 both runnable, neither has a worktree yet.
  const first = setup("", "on", "spec");
  rmSync(first.worktree, { recursive: true });
  const secondState = addSlice(first.root, "s2", "");
  const { paseo, created, started, slugs } = perSlicePaseo();

  // Act: the first pass hands both specs off.
  const handoff = await runFactoryTick(first.root, paseo);

  // Assert: two worktrees, different slugs and folders, one per slice.
  assert.equal(handoff.kind, "fan-out");
  assert.equal(slugs.length, 2);
  assert.notEqual(slugs[0], slugs[1]);
  const worktrees = [field(first.stateFile, "worktree"), field(secondState, "worktree")];
  assert.notEqual(worktrees[0], worktrees[1]);
  assert.deepEqual(worktrees, slugs.map((slug) => join(first.root, `wt-${slug}`)));
  assert.equal(created.length, 0);

  // Act: the next pass works the build seats.
  const seats = await runFactoryTick(first.root, paseo);

  // Assert: one agent per slice, each in that slice's own workspace.
  assert.equal(seats.kind, "fan-out");
  assert.deepEqual(started.map((agent) => agent.workspace).sort(), [field(first.stateFile, "workspace"), field(secondState, "workspace")].sort());
  assert.deepEqual(started.map((agent) => agent.labels.slice).sort(), ["s1", "s2"]);
  assert.equal(created.length, 0);
});

test("a slice that depends on a reviewed slice with an empty proof.md gets no worktree and no agent, while an independent slice does", async () => {
  // Arrange: s1 is reviewed (`ready: review`) but its proof.md is empty; s2 depends on it; s3 depends on nothing.
  const { root, worktree } = setup("ready: review", "on", "spec");
  rmSync(worktree, { recursive: true });
  const dependentState = addSlice(root, "s2", "depends: s1");
  const freeState = addSlice(root, "s3", "");
  writeFileSync(join(sliceDir(root, "m1", "s1"), "proof.md"), "\n");
  const { paseo, started, slugs } = perSlicePaseo();

  // Act: the handoff pass, then the seat pass.
  const handoff = await runFactoryTick(root, paseo);
  const seat = await runFactoryTick(root, paseo);

  // Assert: only the independent s3 moved; s2 waits on s1's proof.
  assert.deepEqual(handoff, { kind: "advanced", slice: "s3", phase: "build" });
  assert.equal(seat.kind, "restarted");
  assert.deepEqual(slugs, ["s3"]);
  assert.deepEqual(started.map((agent) => agent.labels.slice), ["s3"]);
  assert.equal(started[0].workspace, field(freeState, "workspace"));
  assert.equal(field(dependentState, "worktree"), undefined);
  assert.equal(field(dependentState, "agent"), undefined);
});

test("when the first slice's agent can't be started, the second still gets its agent and the error is recorded on the first", async () => {
  // Arrange: two build slices with worktrees; starting an agent in s1's folder always throws.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  const otherState = addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo, created } = perSlicePaseo();
  const started = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === worktree) throw new Error("no capacity for s1");
    return started(request);
  };

  // Act: the pass resolves; the error is s1's own.
  await runFactoryTick(root, paseo);

  // Assert: s2 was still worked, and s1 recorded the error but no agent.
  assert.equal(field(stateFile, "tick_error"), "no capacity for s1");
  assert.deepEqual(created.map((agent) => agent.cwd), [otherTree]);
  assert.equal(field(otherState, "agent"), "new-1");
  assert.equal(field(stateFile, "agent"), undefined);
});

test("when several slices can't start an agent, each records its own error and the pass resolves", async () => {
  // Arrange: two build slices with worktrees; starting an agent always throws, with a message naming the folder.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  const otherState = addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo } = perSlicePaseo();
  paseo.agents.create = async (request) => {
    throw new Error(`no capacity for ${request.cwd}`);
  };

  // Act and assert: no rejection, one recorded error per slice.
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), `no capacity for ${worktree}`);
  assert.equal(field(otherState, "tick_error"), `no capacity for ${otherTree}`);
});

test("a slice that throws on two ticks gets tick_error and one steer, then ready: blocked; neither tick rejects and a sibling slice advances", async () => {
  // Arrange: s1 can't start an agent, with a multi-line message; s2 is an independent spec slice with no worktree yet.
  const { root, worktree, stateFile } = setup("", "on", "build");
  const otherState = addSlice(root, "s2", "");
  const { paseo, steers, started } = steeringPaseo();
  const create = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === worktree) throw new Error(`no capacity for s1\nstack line that is dropped`);
    return create(request);
  };

  // Act: tick 1.
  await runFactoryTick(root, paseo);

  // Assert: the error is recorded on the slice (first line only), the manager heard once, and the sibling slice moved on.
  assert.equal(field(stateFile, "tick_error"), "no capacity for s1");
  assert.equal(field(stateFile, "ready"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /no capacity for s1/);
  assert.ok(field(otherState, "worktree"));

  // Act: tick 2, the same error again.
  await runFactoryTick(root, paseo);

  // Assert: the slice is blocked with the error, the manager heard once more, and the sibling slice got its seat.
  assert.equal(field(stateFile, "ready"), "blocked");
  assert.equal(steers.length, 2);
  assert.match(steers[1], /blocked/);
  assert.match(steers[1], /no capacity for s1/);
  assert.deepEqual(started.map((agent) => agent.workspace), [field(otherState, "workspace")]);
});

test("a slice that threw once and then runs clean has tick_error cleared", async () => {
  // Arrange: the first start throws, the second works.
  const { root, stateFile } = setup("", "on", "build");
  const { paseo, steers } = steeringPaseo();
  const create = paseo.agents.create;
  let calls = 0;
  paseo.agents.create = async (request) => {
    if (calls++ === 0) throw new Error("flaky start");
    return create(request);
  };

  // Act and assert: tick 1 records, tick 2 clears.
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), "flaky start");
  await runFactoryTick(root, paseo);
  assert.equal(field(stateFile, "tick_error"), undefined);
  assert.equal(field(stateFile, "ready"), undefined);
  assert.equal(steers.length, 1);
});

// A steer-collecting perSlicePaseo.
function steeringPaseo(known: Parameters<typeof fakePaseo>[0] = {}) {
  const fake = perSlicePaseo(known);
  const steers: string[] = [];
  fake.paseo.steer = async (line) => steers.push(line);
  return { ...fake, steers };
}

test("held slices in two missions steer each mission's manager when set", async () => {
  const root = mkdtempSync(join(tmpdir(), "tick-"));
  roots.push(root);
  put(join(root, ".harness", "factory", "manager.md"), "---\nagent: repo-mgr\n---\n");
  put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nmanager: mission-a-mgr\n---\n\nM1.\n");
  put(join(root, ".harness", "factory", "missions", "m2", "mission.md"), "M2.\n");
  put(join(sliceDir(root, "m1", "s1"), "state.md"), "---\nphase: build\nrun: on\nready: blocked\n---\n");
  put(join(sliceDir(root, "m1", "s1"), "spec.md"), "Blocked.\n");
  put(join(sliceDir(root, "m1", "s2"), "state.md"), "---\nphase: spec\nrun: on\ndepends: s1\n---\n");
  put(join(sliceDir(root, "m1", "s2"), "spec.md"), "Waits on s1.\n");
  put(join(sliceDir(root, "m2", "s1"), "state.md"), "---\nphase: build\nrun: on\nready: blocked\n---\n");
  put(join(sliceDir(root, "m2", "s1"), "spec.md"), "Blocked.\n");
  put(join(sliceDir(root, "m2", "s2"), "state.md"), "---\nphase: spec\nrun: on\ndepends: s1\n---\n");
  put(join(sliceDir(root, "m2", "s2"), "spec.md"), "Waits on s1.\n");
  const sent: { id: string; text: string }[] = [];
  const managerPaseo: ManagerPaseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({ agent: { status: "idle" } }),
        send: async (text) => {
          sent.push({ id, text });
        },
      }),
      create: async () => {
        throw new Error("unexpected create");
      },
    },
  };
  const { paseo } = perSlicePaseo();
  paseo.steer = (line, mission) => steerManager(root, line, managerPaseo, mission);

  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((item) => item.id).sort(), ["mission-a-mgr", "repo-mgr"]);
  for (const item of sent) assert.match(item.text, /can't start: blocked dependency s1/);
});

test("a run: on slice whose dependency is blocked steers the manager once over two passes and does not start", async () => {
  // Arrange: s1 is blocked; s2 depends on it.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created, slugs } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer naming s2 and its cause, recorded in state.md; s2 got no worktree and no agent.
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
  assert.deepEqual(slugs, []);
  assert.equal(created.length, 0);
});

for (const [name, other] of [
  ["an unknown id", ""],
  ["a slice of another mission", "elsewhere"],
] as const) {
  test(`a run: on slice that depends on ${name} steers the manager once and does not start`, async () => {
    // Arrange: s1 depends on an id that is no slice of m1.
    const { root, worktree, stateFile } = setup(`depends: ${other || "ghost"}`, "on", "spec");
    rmSync(worktree, { recursive: true });
    if (other) {
      put(join(root, ".harness", "factory", "missions", "m2", "mission.md"), "Outcome: elsewhere.\n");
      put(join(sliceDir(root, "m2", other), "state.md"), "---\nphase: spec\n---\n");
    }
    const { paseo, steers, slugs } = steeringPaseo();

    // Act: two passes.
    await runFactoryTick(root, paseo);
    await runFactoryTick(root, paseo);

    // Assert: one steer naming the unknown dependency; s1 never got a worktree.
    assert.deepEqual(steers, [`Slice s1 can't start: unknown dependency ${other || "ghost"}.`]);
    assert.equal(field(stateFile, "held"), `unknown dependency ${other || "ghost"}`);
    assert.deepEqual(slugs, []);
  });
}

test("slices that depend on each other steer the manager once each over two passes and none starts", async () => {
  // Arrange: s1 depends on s2 and s2 on s1.
  const { root, stateFile } = setup("depends: s2", "on", "spec");
  const secondState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer per slice naming the loop, recorded in state.md; nothing started.
  assert.deepEqual(steers, ["Slice s1 can't start: dependency loop s1 -> s2 -> s1.", "Slice s2 can't start: dependency loop s2 -> s1 -> s2."]);
  assert.equal(field(stateFile, "held"), "dependency loop s1 -> s2 -> s1");
  assert.equal(field(secondState, "held"), "dependency loop s2 -> s1 -> s2");
  assert.equal(created.length, 0);
});

test("a run: on slice that depends on an idle slice steers the manager once and does not start", async () => {
  // Arrange: s1 is idle (run off) and not done; s2 depends on it.
  const { root } = setup("", "off", "spec");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers, created } = steeringPaseo();

  // Act: two passes.
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: one steer naming the idle dependency; s2 started nothing.
  assert.deepEqual(steers, ["Slice s2 can't start: idle dependency s1."]);
  assert.equal(field(dependentState, "held"), "idle dependency s1");
  assert.equal(created.length, 0);
});

test("a slice waiting on a dependency still in progress does not steer", async () => {
  // Arrange: s1 is in build with a live agent; s2 depends on it.
  const { root } = setup("agent: a1", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo({ a1: { status: "running" } });

  // Act
  const result = await runFactoryTick(root, paseo);

  // Assert: s1 is worked, s2 waits in silence.
  assert.deepEqual(result, { kind: "alive", slice: "s1", agent: "a1" });
  assert.deepEqual(steers, []);
  assert.equal(field(dependentState, "held"), undefined);
});

test("the held note clears when its cause goes away, and a later cause steers again", async () => {
  // Arrange: s1 is blocked with a live agent; s2 depends on it.
  const { root } = setup("agent: a1\nready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo({ a1: { status: "running" } });

  // Act: blocked, then the manager unblocks s1, then s1 blocks again.
  await runFactoryTick(root, paseo);
  writeSliceState(root, "m1", "s1", { ready: null });
  await runFactoryTick(root, paseo);
  const cleared = field(dependentState, "held");
  writeSliceState(root, "m1", "s1", { ready: "blocked" });
  await runFactoryTick(root, paseo);

  // Assert: the note cleared in between, and each blocked spell steered once.
  assert.equal(cleared, undefined);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1.", "Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

test("a held note the manager never received is not saved, and the next pass with a manager steers once and saves it", async () => {
  // Arrange: s1 is blocked; s2 depends on it; no manager yet, so steer resolves false.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo, steers } = steeringPaseo();
  paseo.steer = async () => false;

  // Act: a pass with no manager, then the manager appears and two more passes run.
  await runFactoryTick(root, paseo);
  const unsent = field(dependentState, "held");
  paseo.steer = async (line) => steers.push(line);
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);

  // Assert: nothing saved until a steer was delivered, then one steer and the note.
  assert.equal(unsent, undefined);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

test("with no steer port a held slice saves no note", async () => {
  // Arrange: s1 is blocked; s2 depends on it; the ports have no steer.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  const { paseo } = steeringPaseo();
  delete paseo.steer;

  // Act
  await runFactoryTick(root, paseo);

  // Assert
  assert.equal(field(dependentState, "held"), undefined);
});

test("a steer that throws leaves the held note unsaved, does not stop other slices, and the next pass retries", async () => {
  // Arrange: s1 is blocked; s2 depends on it; s3 is runnable; the first steer throws.
  const { root } = setup("ready: blocked", "on", "build");
  const dependentState = addSlice(root, "s2", "depends: s1");
  addSlice(root, "s3", "");
  const { paseo, steers, slugs } = steeringPaseo();
  paseo.steer = async () => {
    throw new Error("manager unreachable");
  };

  // Act: a pass whose steer throws, then a pass whose steer is delivered.
  await runFactoryTick(root, paseo);
  const unsent = field(dependentState, "held");
  const ranOthers = slugs.length;
  paseo.steer = async (line) => steers.push(line);
  await runFactoryTick(root, paseo);

  // Assert: the throw saved nothing and s3 still ran; the retry steered once and saved the note.
  assert.equal(unsent, undefined);
  assert.ok(ranOthers > 0);
  assert.deepEqual(steers, ["Slice s2 can't start: blocked dependency s1."]);
  assert.equal(field(dependentState, "held"), "blocked dependency s1");
});

// A ship slice waiting on its merge: green CI left it at `ready: ci` with its PR open. `extra` adds to its state.md and `story` to its story.
function waitingSlice({ extra = "", story = "" } = {}) {
  const ctx = setup(`kind: ship\npr: 7\nready: ci${extra ? `\n${extra}` : ""}`, "on", "ship");
  const file = withStory(ctx, `step: review${story ? `\n${story}` : ""}`, "review-done");
  return { ctx, story: file };
}
const MERGED_AT = "2026-11-08T10:00:00Z";
const merged = (): PrStatus => ({ ...prAt("merged"), mergedAt: MERGED_AT });

test("a ready ship slice whose PR merged is recorded on the slice and its story, with one steer, once", async () => {
  const { ctx, story } = waitingSlice();
  const { paseo, created } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  let reads = 0;
  const ship = shipPorts(paseo, merged());
  paseo.prStatus = async () => { reads++; return ship.pr.current; };
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "idle" });
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(field(story, "status"), "merged");
  assert.equal(field(story, "merged_at"), MERGED_AT);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /s1/);
  assert.match(steers[0], /merged/);
  // A recorded merge leaves the watch: later passes read nothing and start nothing.
  assert.equal(reads, 1);
  assert.equal(created.length + ship.pushed.length + ship.opened.length, 0);
});

test("a merge that takes the mission over the repo's subtractLine records the slice's net lines and files one subtraction slice, with one more steer", async () => {
  // Arrange: the slice's worktree is a git checkout whose merge adds 100 source lines; an earlier slice carries 10, so
  // only the lines recorded at this merge cross the line of 50.
  const { ctx, story } = waitingSlice({ story: "base: main" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ctx.worktree, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(ctx.worktree, "server"));
  put(join(ctx.worktree, "server", "a.ts"), "x\n");
  git("add", "server");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "slice");
  put(join(ctx.worktree, "server", "a.ts"), "x\n".repeat(101));
  git("commit", "-q", "-am", "slice");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge slice", "slice");
  const mergeCommit = git("rev-parse", "HEAD");
  git("checkout", "-q", "slice");
  put(join(ctx.root, ".orchestrator", "pipeline.json"), JSON.stringify({ subtractLine: 50 }));
  put(join(sliceDir(ctx.root, "m1", "s0"), "state.md"), `---\nphase: done\nrun: off\nmerged: 2026-11-01T10:00:00Z\nnet_lines: 10\n---\n`);
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, { ...merged(), mergeCommit });

  // Act
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);

  // Assert: net_lines recorded on the slice and its story (fails if the record call is dropped), and the gate filed once
  assert.equal(field(ctx.stateFile, "net_lines"), "100");
  assert.equal(field(story, "net_lines"), "100");
  const filed = join(sliceDir(ctx.root, "m1", "subtract"), "state.md");
  assert.equal(field(filed, "shape"), "subtract");
  assert.equal(field(filed, "kind"), "ship");
  assert.equal(steers.filter((line) => /ubtraction/.test(line)).length, 1);
  assert.equal(steers.filter((line) => /merged/.test(line)).length, 1);
});

test("a ready ship slice whose PR is still open changes nothing", async () => {
  const { ctx, story } = waitingSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  let reads = 0;
  const ship = shipPorts(paseo, prAt("green"));
  paseo.prStatus = async () => { reads++; return ship.pr.current; };
  await runFactoryTick(ctx.root, paseo);
  assert.equal(reads, 1);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(ctx.stateFile, "ready"), "ci");
  assert.equal(field(story, "status"), "todo");
  assert.equal(steers.length, 0);
});

test("a ready ship slice whose PR was closed without merging is blocked with one steer", async () => {
  const { ctx } = waitingSlice();
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, prAt("closed"));
  for (let pass = 0; pass < 2; pass++) await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "ready"), "blocked");
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /closed without merging/);
});

// Ticket ports for a merged slice: `closed` records each key, `result` is what the close returns, `on` is the closeOnMerge answer.
function ticketPorts(paseo: TickPaseo, on = true) {
  const ticket = { closed: [] as string[], result: { ok: true, error: null } as { ok: boolean; error: string | null }, on, cwds: [] as string[] };
  paseo.closeTicket = async (key) => { ticket.closed.push(key); return ticket.result; };
  paseo.closeOnMerge = async (cwd) => { ticket.cwds.push(cwd); return ticket.on; };
  return ticket;
}

for (const [where, args, key] of [
  ["its state.md", { extra: "jira: ABC-1" }, "ABC-1"],
  ["only its story", { story: "jira: ABC-2" }, "ABC-2"],
  ["both, the slice's own winning", { extra: "jira: ABC-1", story: "jira: ABC-2" }, "ABC-1"],
] as const) {
  test(`a merged slice with a ticket key in ${where} closes that ticket once and says so`, async () => {
    const { ctx } = waitingSlice(args);
    const { paseo } = fakePaseo();
    const steers: string[] = [];
    paseo.steer = async (line) => void steers.push(line);
    shipPorts(paseo, merged());
    const ticket = ticketPorts(paseo);
    for (let pass = 0; pass < 3; pass++) await runFactoryTick(ctx.root, paseo);
    assert.deepEqual(ticket.closed, [key]);
    assert.deepEqual(ticket.cwds, [ctx.worktree]);
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
    assert.equal(steers.length, 1);
    assert.match(steers[0], new RegExp(`${key} closed`));
  });
}

test("a merged slice closes no ticket when closeOnMerge is off or it has no valid key, and is still recorded merged", async () => {
  for (const [args, on] of [[{ extra: "jira: ABC-1" }, false], [{}, true], [{ extra: "jira: nope" }, true]] as const) {
    const { ctx } = waitingSlice(args);
    const { paseo } = fakePaseo();
    shipPorts(paseo, merged());
    const ticket = ticketPorts(paseo, on);
    await runFactoryTick(ctx.root, paseo);
    assert.deepEqual(ticket.closed, []);
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  }
});

test("a failed ticket close writes nothing and steers nothing, and the next pass tries again", async () => {
  const { ctx, story } = waitingSlice({ extra: "jira: ABC-1" });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  ticket.result = { ok: false, error: "Jira is down" };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(story, "status"), "todo");
  assert.equal(steers.length, 0);
  // Jira is back: the retry closes it and records the merge.
  ticket.result = { ok: true, error: null };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1", "ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(steers.length, 1);
});

// A second slice waiting on its merge, after the first: `s2` has no worktree of its own.
const addWaiting = (ctx: { root: string }) => addSlice(ctx.root, "s2", "kind: ship\npr: 8\nready: ci", "ship");

test("a ticket close that throws is a failed close too, and does not stop the pass", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  paseo.closeTicket = async (key) => {
    ticket.closed.push(key);
    throw new Error("network");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(second, "merged"), MERGED_AT);
});

test("a named story that already has a worktree line still gets the new workspace written into its frontmatter", async () => {
  // Arrange: a fresh slice naming a story that has `worktree` but no `workspace`.
  const ctx = setup("", "on", "spec");
  rmSync(ctx.worktree, { recursive: true });
  const story = join(ctx.root, "story.md");
  put(story, "---\ntitle: Named\nstatus: todo\nworktree: /old/wt\n---\n\nBody.\n");
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("\n---\n", `\nstory: ${story}\n---\n`));
  const { paseo } = fakePaseo();

  // Act
  await runFactoryTick(ctx.root, paseo);

  // Assert: the story carries the slice's workspace, and keeps the worktree line it had.
  assert.equal(field(story, "workspace"), field(ctx.stateFile, "workspace"));
  assert.ok(field(story, "workspace"));
  assert.equal(field(story, "worktree"), "/old/wt");
});

test("a settings read that throws leaves that slice to the next pass and does not stop the others", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  const ticket = ticketPorts(paseo);
  paseo.closeOnMerge = async () => {
    throw new Error("settings unreadable");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(ticket.closed, []);
  assert.equal(field(ctx.stateFile, "merged"), undefined);
  assert.equal(field(second, "merged"), MERGED_AT);
});

test("a steer that throws after the merge is recorded does not undo it or stop the other slices", async () => {
  const { ctx } = waitingSlice();
  const second = addWaiting(ctx);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());
  paseo.steer = async () => {
    throw new Error("manager unreachable");
  };
  await runFactoryTick(ctx.root, paseo);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(field(second, "merged"), MERGED_AT);
});

// Model routing at merge: the merged slice's repo holds 20 usual high-risk stories (two review rounds each), 10 "stronger" trial
// stories on p_strong with none, and 12 stories merged after profile.review was promoted to p_cheap, all of which failed review.
function seedRouting(root: string) {
  const stories = join(root, ".harness", "initiatives", "demo", "phases", "1-meter", "stories");
  const trial = JSON.stringify({ step: "implement", dir: "stronger", profile: "p_strong", from: "cursor/composer-2.5" });
  const story = (n: number, at: string, extra: string) => put(join(stories, `${n}.md`), `---\nid: R${n}\ntitle: Seed\nstatus: merged\nmerged_at: ${at}\nvariance: {"costUsd":1}\n${extra}---\n\n## Goal\n\nDone.\n`);
  for (let i = 0; i < 20; i++) story(i, `2026-11-${String(i + 1).padStart(2, "0")}T01:00:00.000Z`, "second_review: x\nreview_rounds: 2\n");
  for (let i = 0; i < 10; i++) story(100 + i, `2026-11-25T01:${String(i).padStart(2, "0")}:00.000Z`, `route_trial: ${trial}\nsecond_review: x\n`);
  setTuning(root, "profile.review", "p_cheap", "trials won", "2026-11-26T00:00:00.000Z");
  for (let i = 0; i < 12; i++) story(200 + i, `2026-11-30T${String(i + 1).padStart(2, "0")}:00:00.000Z`, "review_rounds: 3\nfix_attempts: 1\n");
}
const overrides = (root: string) => readTuning(root).overrides;

test("a merged Orchestrator slice rolls back a worse promotion, then promotes the trialled high-risk profile", async () => {
  // Arrange: a ship slice whose PR merged, in a repo with a worse promotion and 10 winning trials.
  const { ctx } = waitingSlice();
  seedRouting(ctx.root);
  const { paseo } = fakePaseo();
  shipPorts(paseo, merged());

  // Act
  await runFactoryTick(ctx.root, paseo);

  // Assert: the merge is recorded, the worse promotion is put back and the winning trials' key is promoted.
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(overrides(ctx.root)["profile.review"], undefined);
  assert.equal(overrides(ctx.root)["profileHighRisk.implement"], "p_strong");
});

test("a merged slice changes no tuning when seat_route_ladder is off or the slice is not on the Orchestrator repo", async () => {
  // Arrange: the same seeded repo, once with the ladder switched off and once with another repo's package name.
  const off = waitingSlice();
  seedRouting(off.ctx.root);
  put(managerFile(off.ctx.root), "---\nmodel: cursor/composer-2.5\nseat_route_ladder: off\n---\n");
  const other = waitingSlice();
  seedRouting(other.ctx.root);
  writeFileSync(join(other.ctx.root, "package.json"), JSON.stringify({ name: "quickpress" }));

  // Act
  for (const { ctx } of [off, other]) {
    const { paseo } = fakePaseo();
    shipPorts(paseo, merged());
    await runFactoryTick(ctx.root, paseo);
  }

  // Assert: both merges are recorded, and the tuning file is as seeded: the worse promotion stays, nothing new is promoted.
  for (const { ctx } of [off, other]) {
    assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
    assert.equal(overrides(ctx.root)["profile.review"], "p_cheap");
    assert.equal(overrides(ctx.root)["profileHighRisk.implement"], undefined);
  }
});

test("a merged slice whose worktree is gone is still recorded and its ticket closed, reading the PR from the repo root", async () => {
  const { ctx } = waitingSlice({ extra: "jira: ABC-1" });
  rmSync(ctx.worktree, { recursive: true });
  const { paseo } = fakePaseo();
  const steers: string[] = [];
  paseo.steer = async (line) => void steers.push(line);
  const cwds: string[] = [];
  paseo.prStatus = async (cwd) => { cwds.push(cwd); return merged(); };
  const ticket = ticketPorts(paseo);
  await runFactoryTick(ctx.root, paseo);
  assert.deepEqual(cwds, [ctx.root]);
  assert.deepEqual(ticket.closed, ["ABC-1"]);
  assert.deepEqual(ticket.cwds, [ctx.root]);
  assert.equal(field(ctx.stateFile, "merged"), MERGED_AT);
  assert.equal(steers.length, 1);
});

test("after a pass the digest reflects the phase the pass left, even when a slice's pass throws", async () => {
  // Arrange: a spec slice that advances to build, and a second slice whose agent can't be started.
  const { root } = setup("", "on", "spec");
  const otherTree = join(root, "wt2");
  mkdirSync(otherTree);
  addSlice(root, "s2", `worktree: ${otherTree}`, "build");
  const { paseo } = perSlicePaseo();
  const started = paseo.agents.create;
  paseo.agents.create = async (request) => {
    if (request.cwd === otherTree) throw new Error("no capacity for s2");
    return started(request);
  };

  // Act
  await runFactoryTick(root, paseo);

  // Assert: the digest exists and shows s1 at build.
  const digest = readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8");
  assert.match(digest, /m1\/s1: phase build/);
});

// Permission prompts on a live seat: answered in the slice's scope, reported to the manager otherwise.
const bash = (id: string, command: string): SeatPrompt => ({ id, name: "Bash", kind: "tool", detail: { type: "shell", command } });

// A live builder seat `b-1` waiting on `prompts`, with a port that records answers (and removes the answered prompt).
function promptSlice(prompts: SeatPrompt[], state = "") {
  const ctx = setup(`agent: b-1\nseat: builder${state ? `\n${state}` : ""}`, "on", "review");
  const known: Known = { "b-1": { status: "running", pendingPermissions: prompts } };
  const { paseo, created } = fakePaseo(known);
  const answers: PromptAnswer[] = [];
  const steers: string[] = [];
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({
    ...ref(id),
    respondToPermission: async (answer: PromptAnswer) => {
      answers.push(answer);
      known[id].pendingPermissions = known[id].pendingPermissions?.filter((item) => item.id !== answer.requestId);
    },
  });
  paseo.steer = async (line) => { steers.push(line); return true; };
  paseo.now = () => clock;
  return { ...ctx, paseo, created, known, answers, steers, advance: (minutes: number) => (clock += minutes * 60_000) };
}

test("a live seat's prompt inside its worktree is approved once by the tick, with no steer", async () => {
  const { root, stateFile, paseo, answers, steers, created } = promptSlice([bash("p1", 'find . -name "*.ts"'), { id: "p2", name: "Read", kind: "tool", detail: { type: "read", filePath: "server/a.ts" } }]);
  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "b-1" });
  assert.deepEqual(answers.map((answer) => answer.requestId), ["p1", "p2"]);
  assert.deepEqual(answers[0].response, { behavior: "allow" });
  assert.deepEqual(steers, []);
  assert.equal(field(stateFile, "prompt"), undefined);
  assert.equal(created.length, 0);
});

test("a prompt in a slice's extra paths, or the manager's, is approved too", async () => {
  const slice = promptSlice([bash("p1", "ls /e2e/build/dist")], "paths: /e2e/build");
  await runFactoryTick(slice.root, slice.paseo);
  assert.deepEqual(slice.answers.map((answer) => answer.requestId), ["p1"]);

  const factory = promptSlice([bash("p1", "ls ~/qp-e2e")]);
  put(join(factory.root, ".harness", "factory", "manager.md"), "---\npaths: ~/qp-e2e\n---\n");
  await runFactoryTick(factory.root, factory.paseo);
  assert.deepEqual(factory.answers.map((answer) => answer.requestId), ["p1"]);
});

test("a destructive or out-of-scope prompt is left for a human: the manager hears once, and the digest lists it", async () => {
  const { root, stateFile, paseo, answers, steers } = promptSlice([bash("p1", "git push --force origin HEAD")]);
  await runFactoryTick(root, paseo);
  assert.deepEqual(answers, []);
  assert.equal(steers.length, 1);
  assert.match(steers[0], /Slice s1's builder seat waits on a permission prompt the tick won't answer: Bash: git push --force origin HEAD \(pushes to the remote\)\. Answer it in session b-1\./);
  assert.equal(field(stateFile, "prompt"), "p1");
  assert.equal(field(stateFile, "prompt_since"), "2026-11-14T10:00:00.000Z");
  assert.equal(field(stateFile, "prompt_steered"), "asked");
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /## Needs you\n- m1\/s1: phase review, waits on a permission prompt since 2026-11-14T10:00:00.000Z: Bash: git push --force/);
  // The next pass, still within the limit, says nothing more.
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 1);
});

test("a prompt waiting past prompt_minutes is reported stalled once, and the fields clear once it is answered", async () => {
  const { root, stateFile, paseo, steers, known, advance } = promptSlice([bash("p1", "docker compose up -d")]);
  put(join(root, ".harness", "factory", "manager.md"), "---\nprompt_minutes: 5\n---\n");
  await runFactoryTick(root, paseo);
  advance(4);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 1);
  advance(2);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  assert.match(steers[1], /Slice s1's builder seat has waited 6 minutes on a permission prompt: Bash: docker compose up -d \(starts, stops or removes containers\)/);
  assert.equal(field(stateFile, "prompt_steered"), "stalled");
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /stalled on a permission prompt since/);
  advance(30);
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  // A human answered it: the next pass clears the record.
  known["b-1"].pendingPermissions = [];
  await runFactoryTick(root, paseo);
  for (const name of ["prompt", "prompt_what", "prompt_since", "prompt_steered"]) assert.equal(field(stateFile, name), undefined);
  assert.doesNotMatch(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /permission prompt/);
});

test("an undelivered prompt steer is tried again next pass, and a handle that can't answer escalates a safe prompt", async () => {
  const { root, stateFile, paseo, steers } = promptSlice([bash("p1", "npm test")]);
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({ refresh: ref(id).refresh });
  paseo.steer = async (line) => { steers.push(line); return false; };
  await runFactoryTick(root, paseo);
  assert.match(steers[0], /npm test \(this handle can't answer prompts\)/);
  assert.equal(field(stateFile, "prompt"), "p1");
  assert.equal(field(stateFile, "prompt_steered"), undefined);
  paseo.steer = async (line) => { steers.push(line); return true; };
  await runFactoryTick(root, paseo);
  assert.equal(steers.length, 2);
  assert.equal(field(stateFile, "prompt_steered"), "asked");
});

test("a seat restarted after waiting on a prompt drops the old prompt record", async () => {
  const { root, stateFile } = setup("agent: dead-1\nseat: qa\nprompt: p9\nprompt_what: x\nprompt_since: 2026-11-14T10:00:00.000Z\nprompt_steered: asked", "on", "test");
  const { paseo } = fakePaseo({ "dead-1": { status: "error" } });
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  for (const name of ["prompt", "prompt_what", "prompt_since", "prompt_steered"]) assert.equal(field(stateFile, name), undefined);
});

test("seatPrompt trims oversized mission, project and design sections with file references", () => {
  const { root } = setup("", "on", "ship");
  const slice = { ...readFactory(root).missions[0].slices[0], design: "d".repeat(5_000) };
  const prompt = seatPrompt("builder", slice, "m".repeat(2_000), "p".repeat(1_500), "/f/missions/m1/slices/s1");
  assert.match(prompt, /truncated; see `\/f\/missions\/m1\/mission\.md`/);
  assert.match(prompt, /truncated; see `\/f\/project\.md`/);
  assert.match(prompt, /truncated; see `\/f\/missions\/m1\/slices\/s1\/design\.md`/);
  assert.ok(!prompt.includes("m".repeat(1_300)));
  assert.ok(!prompt.includes("p".repeat(900)));
  assert.ok(!prompt.includes("d".repeat(4_100)));
});

test("the builder seat's prompt carries the undo guard; other seats' don't", async () => {
  const { root } = setup("", "on", "ship");
  const slice = readFactory(root).missions[0].slices[0];
  assert.ok(seatPrompt("builder", slice, "o", "p", "/h").includes(UNDO_GUARD));
  assert.ok(!seatPrompt("qa", slice, "o", "p", "/h").includes(UNDO_GUARD));
  assert.match(UNDO_GUARD, /never run a whole-file `git checkout`, `git restore` or `git stash` on a file with uncommitted work/i);
});

test("the reviewer seat's prompt names review-done and review-failed markers", () => {
  const { root } = setup("", "on", "ship");
  const slice = readFactory(root).missions[0].slices[0];
  const prompt = seatPrompt("reviewer", slice, "o", "p", "/h");
  assert.match(prompt, /set `## Status`.*`review-done`/);
  assert.match(prompt, /`review-failed`/);
  assert.match(prompt, /Do not write `approved`/);
  assert.ok(!seatPrompt("qa", slice, "o", "p", "/h").includes("review-done"));
});

test("another repo's seat on a Cursor profile never falls back to a Claude model", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Composer", provider: "cursor", model: "composer-2.5" };
  const { root, worktree } = setup("agent: dead-1", "on", "test");
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(root, "qa", composer.id);
  const { paseo } = fakePaseo({ "dead-1": { status: "error" } });
  const attempted: string[] = [];
  paseo.agents.create = async (request) => { attempted.push(request.config.provider); return Promise.reject(new Error("down")); };
  await runFactoryTick(root, withProfiles(paseo, [composer, deep, fast, runner]));
  assert.ok(attempted.length > 0 && attempted.every((provider) => provider.startsWith("cursor/")));
});

test("this repo's seat stays on Claude even under a Cursor runner", async () => {
  const { root } = setup("agent: dead-1", "on", "test");
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  const list: AgentProfile[] = [{ id: "p_cr", name: "Runner", provider: "cursor", model: "composer-2.5" }, fast];
  await runFactoryTick(root, { ...paseo, profiles: async () => ({ list, runnerProfileId: "p_cr" }) });
  assert.deepEqual(created.map((item) => item.config), [{ provider: "claude/claude-sonnet-5-5" }]);
});

test("a slice in another repo's worktree falls back to Cursor when unset, and respects explicit non-Cursor seat profiles", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };
  const profiles = [composer, grokDeep, agy, deep, fast, runner];

  // Unset seat profile falls back to Cursor Composer even with a Claude runner.
  const unset = setup("agent: dead-1", "on", "test");
  writeFileSync(join(unset.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(unset.root, "qa");
  const unsetPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(unset.root, withProfiles(unsetPaseo.paseo, profiles));
  assert.deepEqual(unsetPaseo.created.map((item) => (item.config as { provider: string }).provider), ["cursor/composer-2.5"]);

  // Explicit Antigravity seat profile wins and does not fall back to Cursor.
  const explicitAgy = setup("agent: dead-1", "on", "test");
  writeFileSync(join(explicitAgy.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(explicitAgy.root, "qa", agy.id);
  const agyPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(explicitAgy.root, withProfiles(agyPaseo.paseo, profiles));
  assert.deepEqual(agyPaseo.created.map((item) => (item.config as { provider: string }).provider), ["antigravity/gemini-4-neon"]);

  // Explicit Claude seat profile wins too.
  const explicitClaude = setup("agent: dead-1", "on", "test");
  writeFileSync(join(explicitClaude.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(explicitClaude.root, "qa", fast.id);
  const claudePaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(explicitClaude.root, withProfiles(claudePaseo.paseo, profiles));
  assert.deepEqual(claudePaseo.created.map((item) => (item.config as { provider: string }).provider), ["claude/claude-sonnet-5-5"]);
});

test("a slice in another repo's worktree puts the reviewer on the Cursor deep tier when unset", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const grokFast: AgentProfile = { id: "p_fast", name: "Grok fast", provider: "cursor", model: "grok-code-fast" };
  const { root, worktree, stateFile } = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  const { paseo, created } = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(root, withProfiles(paseo, [composer, grokFast, grokDeep, deep, fast, runner]));
  assert.equal(field(stateFile, "seat"), "reviewer");
  assert.deepEqual(created.map((item) => (item.config as { provider: string }).provider), ["cursor/grok-4.7"]);
});

test("a product repo reviewer seat respects an explicit Antigravity or Cursor seat profile", async () => {
  const composer: AgentProfile = { id: "p_comp", name: "Business - Coder", provider: "cursor", model: "composer-2.5" };
  const grokDeep: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
  const agy: AgentProfile = { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon" };

  const agyRev = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(agyRev.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(agyRev.root, "reviewer", agy.id);
  const agyPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(agyRev.root, withProfiles(agyPaseo.paseo, [composer, grokDeep, agy, deep, fast, runner]));
  assert.deepEqual(agyPaseo.created.map((item) => (item.config as { provider: string }).provider), ["antigravity/gemini-4-neon"]);

  const compRev = setup("agent: dead-1\nseat: reviewer", "on", "review");
  writeFileSync(join(compRev.worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  seatFile(compRev.root, "reviewer", composer.id);
  const compPaseo = fakePaseo({ "dead-1": { status: "error" } });
  await runFactoryTick(compRev.root, withProfiles(compPaseo.paseo, [composer, grokDeep, agy, deep, fast, runner]));
  assert.deepEqual(compPaseo.created.map((item) => (item.config as { provider: string }).provider), ["cursor/composer-2.5"]);
});

test("A: a build slice with another slice's idle agent id gets a fresh builder", async () => {
  const ctx = setup("agent: scout-1\nphase: build");
  const { paseo, created } = fakePaseo({
    "scout-1": {
      status: "idle",
      attentionReason: "finished",
      labels: { kind: "factory-seat", seat: "builder", "factory-slice": "scout-1", "factory-mission": "m1" },
    },
  });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created[0].labels.slice, "s1");
});

test("B: build-done in proof commits, syncs the story and moves to test when the loop marker is missing", async () => {
  const ctx = setup("agent: b-1\nseat: builder");
  withStory(ctx, "step: plan\nround: 1\nagent: b-1\nstatus: planning", "plan-running", cycles(true));
  writeProof(ctx.root, "build-done");
  writeFileSync(join(ctx.worktree, "widget.ts"), "export const w = 1;\n");
  const { paseo, commits, created } = fakePaseo({
    "b-1": { status: "idle", attentionReason: "finished", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1", "factory-mission": "m1" } },
  });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(field(ctx.stateFile, "phase"), "test");
  assert.equal(field(field(ctx.stateFile, "story")!, "step"), "implement");
  assert.equal(created.length, 0);
});

test("D: a long idle seat is recovered and named in the digest", async () => {
  const now = new Date("2026-11-15T12:00:00.000Z").getTime();
  const idleSince = new Date(now - 11 * 60_000).toISOString();
  const { root, stateFile } = setup(`agent: b-1\nidle_since: ${idleSince}`);
  const { paseo, created } = fakePaseo({ "b-1": { status: "idle" } });
  paseo.now = () => now;
  const sent: string[] = [];
  paseo.send = async (_id, text) => {
    sent.push(text);
  };
  assert.equal((await runFactoryTick(root, paseo)).kind, "restarted");
  assert.equal(created.length, 1);
  assert.match(field(stateFile, "stall")!, /idle 10\+ minutes/);
  assert.match(readFileSync(join(root, ".harness", "factory", "digest.md"), "utf8"), /idle 10\+ minutes/);
});

describe("infra retries (infra_retry: on)", () => {
  const CANCEL = "http/2 stream closed with error code CANCEL";
  const T = Date.parse("2026-12-07T12:00:00Z");
  const optIn = (root: string, extra = "") =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nround_cap: 3\ninfra_retry: on\n${extra}---\nOutcome: one slice lands.\n`);
  const withSend = (paseo: TickPaseo, at = T, fail = false) => {
    const sent: { id: string; text: string }[] = [];
    paseo.send = async (id, text) => {
      if (fail) throw new Error("closed");
      sent.push({ id, text });
    };
    paseo.now = () => at;
    return sent;
  };
  const fields = (file: string) => readFileSync(file, "utf8");

  test("a seat that died on a CANCEL is sent continue, with no new seat, attempt or restart", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 3");
    optIn(root);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sent = withSend(paseo);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "alive", slice: "s1", agent: "dead-1" });
    assert.equal(created.length, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Continue from \.harness\/state\.md/);
    const state = fields(stateFile);
    assert.match(state, /attempt: 3/);
    assert.match(state, /infra_retries: 1/);
    assert.match(state, /infra_sent: dead-1/);
    assert.match(state, /infra_last: http\/2 stream closed/);
    assert.doesNotMatch(state, /respawns:/);
  });

  test("a seat still errored after its continue is replaced past the backoff, spending no attempt or restart", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 3\ninfra_key: build:0\ninfra_retries: 1\ninfra_sent: dead-1\ninfra_retry_after: 2026-12-07T12:01:00.000Z");
    optIn(root);
    const early = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    withSend(early.paseo, T);
    const waiting = await runFactoryTick(root, early.paseo);
    assert.equal(waiting.kind, "waiting");
    assert.equal(early.created.length, 0);

    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sent = withSend(paseo, T + 61_000);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sent.length, 0);
    assert.equal(created.length, 1);
    const state = fields(stateFile);
    assert.match(state, /attempt: 3/);
    assert.match(state, /infra_retries: 2/);
    assert.doesNotMatch(state, /respawns:/);
  });

  test("a continue that won't send starts a new seat at once, as an infra retry", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 2");
    optIn(root);
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: "API Error: 529 overloaded" } });
    withSend(paseo, T, true);
    assert.deepEqual(await runFactoryTick(root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created.length, 1);
    assert.match(fields(stateFile), /attempt: 2/);
  });

  test("over the infra cap the slice holds as an outage, not stuck, and is released after the wait", async () => {
    const { root, stateFile } = setup("agent: dead-1\nattempt: 2\ninfra_key: build:0\ninfra_retries: 2\ninfra_sent: dead-1");
    optIn(root, "infra_retry_cap: 2\n");
    const lines: string[] = [];
    const { paseo, created } = fakePaseo({ "dead-1": { status: "error", lastError: "503 Service Unavailable" } });
    withSend(paseo);
    paseo.steer = async (line) => void lines.push(line);
    const held = await runFactoryTick(root, paseo);
    assert.equal(held.kind, "waiting");
    assert.equal(created.length, 0);
    assert.match(fields(stateFile), /hold: infra/);
    assert.doesNotMatch(fields(stateFile), /hold: stuck/);
    assert.match(lines.join("\n"), /provider outage, not a stuck slice/);

    const still = fakePaseo({ "dead-1": { status: "error", lastError: "503" } });
    withSend(still.paseo, T + 10 * 60_000);
    assert.match(String((await runFactoryTick(root, still.paseo) as { why?: string }).why), /provider outage/);

    const later = fakePaseo({ "dead-1": { status: "error", lastError: "503" } });
    withSend(later.paseo, T + 31 * 60_000);
    assert.deepEqual(await runFactoryTick(root, later.paseo), { kind: "alive", slice: "s1", agent: "dead-1" });
    const state = fields(stateFile);
    assert.doesNotMatch(state, /hold: infra/);
    assert.match(state, /infra_retries: 1/);
  });

  test("a real failure, or a mission that hasn't opted in, restarts the seat as before", async () => {
    const real = setup("agent: dead-1\nattempt: 1");
    optIn(real.root);
    const a = fakePaseo({ "dead-1": { status: "error", lastError: "TypeError: x is not a function" } });
    const sentA = withSend(a.paseo);
    assert.deepEqual(await runFactoryTick(real.root, a.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sentA.length, 0);
    assert.match(fields(real.stateFile), /attempt: 2/);
    assert.match(fields(real.stateFile), /respawns: 1/);

    const off = setup("agent: dead-1\nattempt: 1");
    const b = fakePaseo({ "dead-1": { status: "error", lastError: CANCEL } });
    const sentB = withSend(b.paseo);
    assert.deepEqual(await runFactoryTick(off.root, b.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(sentB.length, 0);
    assert.match(fields(off.stateFile), /attempt: 2/);
  });
});

test("an Implement step whose session died on a CANCEL is continued, then relaunched without spending an attempt (infra_retry: on)", async () => {
  const ctx = setup("agent: i-1\nattempt: 4");
  put(join(ctx.root, ".harness", "factory", "missions", "m1", "mission.md"), "---\nround_cap: 3\ninfra_retry: on\n---\nOutcome: one slice lands.\n");
  withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
  const T = Date.parse("2026-12-07T12:00:00Z");
  const CANCEL = "http/2 stream closed with error code CANCEL";
  const first = fakePaseo({ "i-1": { status: "error", lastError: CANCEL } });
  const sent: string[] = [];
  first.paseo.send = async (_id, text) => void sent.push(text);
  first.paseo.now = () => T;
  assert.deepEqual(await runFactoryTick(ctx.root, first.paseo), { kind: "alive", slice: "s1", agent: "i-1" });
  assert.equal(first.created.length, 0);
  assert.equal(sent.length, 1);

  const second = fakePaseo({ "i-1": { status: "error", lastError: CANCEL } });
  second.paseo.send = async () => undefined;
  second.paseo.now = () => T + 2 * 60_000;
  assert.deepEqual(await runFactoryTick(ctx.root, second.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.deepEqual(second.created[0].labels, sliceLabels("implement", "1"));
  assert.equal(field(ctx.stateFile, "attempt"), "4");
  assert.equal(field(ctx.stateFile, "infra_retries"), "2");
  assert.doesNotMatch(readFileSync(ctx.stateFile, "utf8"), /respawns:/);
});

describe("worktree evidence before a build seat is replaced (evidence_check: on)", () => {
  const SPECS = "npx playwright test e2e/story.spec.ts";
  const optIn = (root: string) =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\nround_cap: 3\nevidence_check: on\nevidence_cmd: ${SPECS}\n---\nOutcome: one slice lands.\n`);
  // A worktree on a base commit (origin/main) with `work` commits over it.
  const repoWith = (worktree: string, work = 1) => {
    const repo = gitWorktree(worktree);
    repo.commit("base");
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: worktree });
    let head = "";
    for (let i = 0; i < work; i++) head = repo.commit(`work ${i + 1}`);
    return head;
  };
  // The background run, done at once with `ok`; `runs` counts the commands it was given.
  const evidencePorts = (ok: boolean) => {
    const runs: string[] = [];
    return {
      runs,
      ports: {
        run: (job: { command: string; head: string; result: string }) => {
          runs.push(job.command);
          mkdirSync(join(job.result, ".."), { recursive: true });
          writeFileSync(job.result, JSON.stringify({ head: job.head, command: job.command, status: "done", ok, tail: ok ? "2 passed" : "1 failed" }));
          return 4242;
        },
        alive: () => false,
      },
    };
  };
  const tick = async (root: string, known: Known, ok: boolean) => {
    const made = fakePaseo(known);
    const ev = evidencePorts(ok);
    made.paseo.evidence = ev.ports;
    made.paseo.buildGate = async () => [];
    return { ...made, runs: ev.runs, result: await runFactoryTick(root, made.paseo) };
  };

  test("replay of a seat that died after committing: the worktree proves the build, so it goes to test with no new seat", async () => {
    const ctx = setup("agent: i-1\nattempt: 4");
    optIn(ctx.root);
    const story = withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "implement-running", cycles(false));
    const head = repoWith(ctx.worktree, 3);
    const dead = { "i-1": { status: "error", lastError: "http/2 stream closed with error code CANCEL" } };

    const first = await tick(ctx.root, dead, true);
    assert.equal(first.result.kind, "waiting");
    assert.match(String((first.result as { why: string }).why), /checking the worktree/);
    assert.deepEqual(first.runs, [SPECS]);
    assert.equal(first.created.length, 0);

    const second = await tick(ctx.root, dead, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal(second.runs.length, 0);
    assert.equal(second.created.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "test");
    assert.equal(field(ctx.stateFile, "attempt"), "4");
    assert.equal(field(ctx.stateFile, "head"), head);
    assert.doesNotMatch(readFileSync(ctx.stateFile, "utf8"), /respawns:|hold:/);
    assert.match(readFileSync(join(sliceDir(ctx.root, "m1", "s1"), "proof.md"), "utf8"), /build-done \(from evidence: [0-9a-f]{7}, 3 commits ahead/);
    assert.equal(readMarker(readFileSync(join(ctx.worktree, ".harness", "state.md"), "utf8")).marker, "implement-done");
    assert.ok(!field(story, "agent"));
  });

  test("a builder seat with no story is finished from evidence too", async () => {
    const ctx = setup("agent: dead-1\nattempt: 1");
    optIn(ctx.root);
    repoWith(ctx.worktree);
    const dead = { "dead-1": { status: "error" } };
    await tick(ctx.root, dead, true);
    const second = await tick(ctx.root, dead, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "test" });
    assert.equal(second.created.length, 0);
  });

  test("failing specs, no commits, a dirty tree or no opt-in replace the seat as before, and a failed head never reruns", async () => {
    const failing = setup("agent: dead-1\nattempt: 1");
    optIn(failing.root);
    repoWith(failing.worktree);
    const dead = () => ({ "dead-1": { status: "error" } });
    await tick(failing.root, dead(), false);
    const after = await tick(failing.root, dead(), false);
    assert.deepEqual(after.result, { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(after.runs.length, 0);
    assert.equal(field(failing.stateFile, "attempt"), "2");

    const empty = setup("agent: dead-1\nattempt: 1");
    optIn(empty.root);
    repoWith(empty.worktree, 0);
    const none = await tick(empty.root, dead(), true);
    assert.equal(none.result.kind, "restarted");
    assert.equal(none.runs.length, 0);

    const dirty = setup("agent: dead-1\nattempt: 1");
    optIn(dirty.root);
    repoWith(dirty.worktree);
    writeFileSync(join(dirty.worktree, "half-done.ts"), "export {};\n");
    const unclean = await tick(dirty.root, dead(), true);
    assert.equal(unclean.result.kind, "restarted");
    assert.equal(unclean.runs.length, 0);

    const off = setup("agent: dead-1\nattempt: 1");
    repoWith(off.worktree);
    const plain = await tick(off.root, dead(), true);
    assert.equal(plain.result.kind, "restarted");
    assert.equal(plain.runs.length, 0);
  });
});

describe("follow-up acceptance checked at the base head before any seat (followup_check: on)", () => {
  const ACCEPT = "npm test -- widget";
  const optIn = (root: string, on = true) =>
    put(join(root, ".harness", "factory", "missions", "m1", "mission.md"), `---\n${on ? "followup_check: on\n" : ""}---\nOutcome: one slice lands.\n`);
  const spec = (root: string, accept = true) =>
    put(join(sliceDir(root, "m1", "s1"), "spec.md"), `${accept ? `---\naccept_cmd: ${ACCEPT}\n---\n` : ""}Finish the widget.\n`);
  // The slice repo (the factory root) with a base commit at origin/main.
  const baseRepo = (root: string) => {
    const repo = gitWorktree(root);
    const head = repo.commit("parent merged");
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
    return head;
  };
  const followUp = (accept = true, on = true) => {
    const ctx = setup("follow_up_of: s0", "on", "spec");
    optIn(ctx.root, on);
    spec(ctx.root, accept);
    return { ...ctx, head: baseRepo(ctx.root) };
  };
  // The background run, done at once with `ok`; `jobs` holds what it was given.
  const tick = async (root: string, ok: boolean) => {
    const made = fakePaseo();
    const jobs: { command: string; repo: string; head: string }[] = [];
    const lines: string[] = [];
    made.paseo.steer = async (line) => {
      lines.push(line);
    };
    made.paseo.followupCheck = {
      run: (job) => {
        jobs.push(job);
        mkdirSync(join(job.result, ".."), { recursive: true });
        writeFileSync(job.result, JSON.stringify({ head: job.head, command: job.command, status: "done", ok, tail: ok ? "1 passed" : "1 failed" }));
        return 4242;
      },
      alive: () => false,
    };
    return { ...made, jobs, lines, result: await runFactoryTick(root, made.paseo) };
  };

  test("a follow-up whose acceptance passes at main is closed already-met with no seat and no workspace", async () => {
    const ctx = followUp();
    const first = await tick(ctx.root, true);
    assert.equal(first.result.kind, "waiting");
    assert.match(String((first.result as { why: string }).why), /checking its acceptance/);
    assert.equal(first.jobs.length, 1);
    assert.equal(first.jobs[0].command, ACCEPT);
    assert.equal(first.jobs[0].head, ctx.head);
    assert.equal(realpathSync(first.jobs[0].repo), realpathSync(ctx.root));
    assert.equal(field(ctx.stateFile, "phase"), "spec");

    const second = await tick(ctx.root, true);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "done" });
    assert.equal(second.jobs.length, 0);
    assert.equal(second.created.length, 0);
    assert.equal(second.worktrees.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "done");
    assert.equal(field(ctx.stateFile, "verdict"), "already-met");
    assert.equal(field(ctx.stateFile, "proven_head"), ctx.head);
    assert.equal(field(ctx.stateFile, "run"), "off");
    assert.equal(field(ctx.stateFile, "ready"), "ci");
    assert.equal(second.lines.length, 1);
    assert.match(second.lines[0], /s1 closed already-met/);

    const third = await tick(ctx.root, true);
    assert.equal(third.created.length, 0);
    assert.equal(third.jobs.length, 0);
  });

  test("a failing check starts the follow-up as today", async () => {
    const ctx = followUp();
    await tick(ctx.root, false);
    const second = await tick(ctx.root, false);
    assert.deepEqual(second.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(second.jobs.length, 0);
    assert.equal(field(ctx.stateFile, "phase"), "build");
    assert.notEqual(field(ctx.stateFile, "verdict"), "already-met");
  });

  test("a follow-up with no accept_cmd starts as today and notes it was not checkable", async () => {
    const ctx = followUp(false);
    const first = await tick(ctx.root, true);
    assert.deepEqual(first.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(first.jobs.length, 0);
    assert.match(String(field(ctx.stateFile, "followup_check")), /not checkable/);
  });

  test("with the flag off a follow-up starts as today and nothing runs", async () => {
    const ctx = followUp(true, false);
    const first = await tick(ctx.root, true);
    assert.deepEqual(first.result, { kind: "advanced", slice: "s1", phase: "build" });
    assert.equal(first.jobs.length, 0);
    assert.equal(field(ctx.stateFile, "followup_check"), undefined);
  });
});
