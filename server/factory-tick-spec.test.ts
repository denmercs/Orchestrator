import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { namedStories, readFactory, sliceDir, storyKey } from "./factory-layout";
import { missionHooks, QUICKPRESS_REA_MISSION } from "./mission-hooks";
import { buildContext, runFactoryTick } from "./factory-tick";
import { writeFrontmatter } from "./harness-layout";
import { SKIP_NO_SYMLINKS, withHome } from "../test-support/platform.mjs";
import { roots, put, setup, type Known, fakePaseo, field, underFirstMission, testSlice } from "./factory-tick-fixtures";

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
