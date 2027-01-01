import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { MARKERS } from "../shared/story-method";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { sliceDir } from "./factory-layout";
import { applyStuck, noteRespawn, stuckHoldGate } from "./factory-stuck-cap";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import {
  BUILD_DONE,
  STALL_MINUTES,
  buildDoneSignal,
  confirmDead,
  finishBuildSeat,
  leaveBuild,
  sliceAgentStale,
  stallTimedOut,
} from "./factory-phases";
import type { TickPaseo } from "./factory-tick";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const slice = (extra: Record<string, string> = {}) => ({
  id: "s1",
  mission: "m1",
  state: parseSliceState({ phase: "build", run: "on", worktree: "/w", story: "/w/.harness/story.md", ...extra }),
  spec: "Do it.",
  design: "",
  proof: "",
});

const agents: TickPaseo["agents"] = {
  ref: (id: string) => ({
    refresh: async () => ({ agent: { id, status: "idle" as const, labels: { kind: "factory-seat", seat: "builder", "factory-slice": "scout-1" } } }),
  }),
  create: async () => ({ id: "x" }),
};

test("A: an idle agent on another slice is stale", async () => {
  assert.equal(await sliceAgentStale(slice({ agent: "a1" }), "builder", "a1", { status: "idle" }, agents), true);
});

test("A: a running builder for this slice is not stale", async () => {
  const live: TickPaseo["agents"] = {
    ref: () => ({
      refresh: async () => ({ agent: { status: "running", labels: { kind: "factory-seat", seat: "builder", "factory-slice": "s1" } } }),
    }),
    create: async () => ({ id: "x" }),
  };
  assert.equal(await sliceAgentStale(slice({ agent: "a1" }), "builder", "a1", { status: "running" }, live), false);
});

test("A: a missing agent is stale", async () => {
  const gone: TickPaseo["agents"] = {
    ref: () => ({ refresh: async () => null }),
    list: async () => ({ entries: [] }),
    create: async () => ({ id: "x" }),
  };
  assert.equal(await confirmDead(gone, "gone", null), true);
  assert.equal(await sliceAgentStale(slice(), "builder", "gone", null, gone), true);
});

test("B: build-done in proof finishes build and moves to test", async () => {
  const root = mkdtempSync(join(tmpdir(), "stall-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const story = join(worktree, ".harness", "story.md");
  writeFileSync(story, "---\nstep: plan\nstatus: planning\n---\n");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S\n\n## Status\nplan-running\n");
  execFileSync("git", ["init"], { cwd: worktree });
  execFileSync("git", ["config", "user.email", "t@test"], { cwd: worktree });
  execFileSync("git", ["config", "user.name", "t"], { cwd: worktree });
  writeFileSync(join(worktree, "code.ts"), "x");
  execFileSync("git", ["add", "code.ts"], { cwd: worktree });
  execFileSync("git", ["commit", "-m", "start"], { cwd: worktree });
  writeFileSync(join(worktree, "code.ts"), "xy");
  putSlice(root, worktree, story);
  writeFileSync(join(sliceDir(root, "m1", "s1"), "proof.md"), `${BUILD_DONE}\n`);
  const commits: string[] = [];
  const result = await finishBuildSeat(
    root,
    {
      id: "s1",
      mission: "m1",
      state: parseSliceState({
        phase: "build",
        run: "on",
        worktree,
        story,
        agent: "b-1",
      }),
      spec: "x",
      design: "",
      proof: BUILD_DONE,
    },
    { agents: { ref: () => ({ refresh: async () => null }), create: async () => ({ id: "x" }) }, commit: async () => { commits.push("yes"); return true; } },
    { title: "s1" },
    { status: "idle", attentionReason: "finished" },
  );
  assert.deepEqual(result, { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  assert.equal(readFrontmatter(story, "step"), "implement");
  assert.equal(readFrontmatter(join(sliceDir(root, "m1", "s1"), "state.md"), "phase"), "test");
  assert.match(readFileSync(join(worktree, ".harness", "state.md"), "utf8"), /implement-done/);
});

test("B: the agent's last message can signal build done", () => {
  assert.equal(buildDoneSignal(slice(), { lastMessage: "The build is done." }), true);
});

test("D: stall timeout fires after ten idle minutes", () => {
  const now = Date.now();
  const stalled: FactorySlice = {
    ...slice(),
    state: parseSliceState({
      phase: "build",
      run: "on",
      worktree: "/w",
      story: "/w/.harness/story.md",
      agent: "a1",
      idle_since: new Date(now - STALL_MINUTES * 60_000 - 1).toISOString(),
    }),
  };
  assert.equal(stalled.state.idle_since.length > 0, true);
  assert.equal(stallTimedOut(stalled, () => now), true);
  const fresh = { ...slice(), state: parseSliceState({ phase: "build", run: "on", idle_since: new Date(now - 60_000).toISOString() }) };
  assert.equal(stallTimedOut(fresh, () => now), false);
});

function putSlice(root: string, worktree: string, story: string) {
  const dir = sliceDir(root, "m1", "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.md"), `---\nphase: build\nrun: on\nworktree: ${worktree}\nstory: ${story}\nagent: b-1\n---\n`);
  writeFileSync(join(root, ".harness", "factory", "project.md"), "p\n");
  mkdirSync(join(root, ".harness", "factory", "missions", "m1", "slices", "s1"), { recursive: true });
}

function readFrontmatter(file: string, key: string) {
  const text = readFileSync(file, "utf8");
  return text.match(new RegExp(`^${key}: (.*)$`, "m"))?.[1];
}
// A factory with one build slice whose worktree is a git repo; `head` is recorded in state.md as the seat start would.
function gitFixture() {
  const root = mkdtempSync(join(tmpdir(), "stall-head-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "t@test");
  git("config", "user.name", "t");
  writeFileSync(join(worktree, "code.ts"), "0");
  git("add", "code.ts");
  git("commit", "-qm", "start");
  const dir = sliceDir(root, "m1", "s1");
  mkdirSync(dir, { recursive: true });
  const stateFile = join(dir, "state.md");
  writeFileSync(stateFile, `---\nphase: build\nrun: on\nworktree: ${worktree}\nhead: ${git("rev-parse", "HEAD")}\n---\n`);
  const commit = (n: number) => {
    writeFileSync(join(worktree, "code.ts"), String(n));
    git("commit", "-qam", `change ${n}`);
  };
  const read = (): FactorySlice => ({ ...slice(), state: parseSliceState(frontmatter(readFileSync(stateFile, "utf8"))) });
  return { root, stateFile, commit, read, head: () => git("rev-parse", "HEAD") };
}

const ports = { steer: async () => undefined };

test("OG-S24: a local unpushed commit during a seat does not hold stalls", async () => {
  const { root, stateFile, commit, read, head } = gitFixture();
  // Default caps allow 2 restarts; without a new commit the third would hold.
  for (let n = 1; n <= 3; n++) {
    commit(n);
    assert.equal(await noteRespawn(root, read(), ports), null, `restart ${n} follows a new commit`);
  }
  const fields = frontmatter(readFileSync(stateFile, "utf8"));
  assert.equal(fields.hold, undefined);
  assert.equal(fields.head, head(), "the recorded head follows the new commit");
  assert.equal(fields.respawns, "0");
});

test("OG-S24: restarts with no new commit still hold stalls at the same cap", async () => {
  const { root, stateFile, read } = gitFixture();
  assert.equal(await noteRespawn(root, read(), ports), null);
  assert.equal(await noteRespawn(root, read(), ports), null);
  assert.equal((await noteRespawn(root, read(), ports))?.kind, "waiting");
  assert.equal(frontmatter(readFileSync(stateFile, "utf8")).stuck_reason, "stalls");
});

// The git fixture with a story on `implement`, a finished seat (`implement-done`) and one new commit since `head`.
function finishedSeat(storyExtra = "") {
  const fx = gitFixture();
  const worktree = join(fx.root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const story = join(worktree, ".harness", "story.md");
  writeFileSync(story, `---\nstep: implement\nround: 1\nstatus: implementing\n${storyExtra}---\n`);
  writeFileSync(join(worktree, ".harness", "state.md"), `# S\n\n## Status\n${MARKERS.implementDone}\n\n## Cycles\n- [x] Cycle 1 — done\n`);
  writeFileSync(fx.stateFile, `${readFileSync(fx.stateFile, "utf8").trimEnd().replace(/\n---$/, "")}\nstory: ${story}\nagent: b-1\n---\n`);
  fx.commit(1);
  const commits: string[] = [];
  const idle = { refresh: async () => ({ agent: { status: "idle" as const, lastMessage: null } }) };
  const tick: TickPaseo = {
    steps: { api: {}, readPipeline: async () => ({ phases: [], sources: [] }), readAgentConfig: async () => ({}) } as unknown as TickPaseo["steps"],
    agents: { ref: () => idle, create: async () => ({ id: "x" }) },
    commit: async () => {
      commits.push("yes");
      return true;
    },
    buildGate: async () => [],
  };
  const ctx = { id: "s1", title: "s1", body: "Do it.", ticketKey: null, ticketUrl: null, storyFile: story, storiesDir: null, phaseLabel: null, phaseTitle: null, architectureFile: null, initiativeTitle: null, initiativeFile: null, branch: "s1", base: "origin/main" };
  return { ...fx, story, commits, tick, ctx };
}

test("OG-S24: implement-done plus a new commit advances to test instead of restarting build", async () => {
  const { root, stateFile, read, tick, ctx, commits } = finishedSeat();
  const result = await leaveBuild(root, read(), tick, ctx);
  assert.deepEqual(result, { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(commits.length, 1);
  const fields = frontmatter(readFileSync(stateFile, "utf8"));
  assert.equal(fields.phase, "test");
  assert.ok(!fields.respawns || fields.respawns === "0", "no restart is counted");
});

test("OG-S24: a story agent that blocks a finished seat is logged as the stall", async () => {
  const { root, stateFile, read, tick, ctx, commits } = finishedSeat("agent: old-1\n");
  // The story still names an idle, unarchived agent, so the finished seat cannot leave build.
  assert.equal(await leaveBuild(root, read(), tick, ctx), null);
  assert.equal(commits.length, 0);
  assert.match(frontmatter(readFileSync(stateFile, "utf8")).stall, /implement-done.*old-1/);
});

test("OG-S24: a released slice whose story names an old idle agent advances on the next pass", async () => {
  const { root, stateFile, story, read, tick, ctx } = finishedSeat("agent: old-1\n");
  // Held as stuck with its seat cleared (as `applyStuck` leaves it), then the human retries.
  writeFrontmatter(stateFile, { agent: null, hold: "stuck", stuck_reason: "stalls", resolve: "retry" });
  assert.equal(await stuckHoldGate(root, read()), null);
  assert.equal(frontmatter(readFileSync(story, "utf8")).agent, undefined, "release clears the story's agent");
  assert.deepEqual(await leaveBuild(root, read(), tick, ctx), { kind: "advanced", slice: "s1", phase: "test" });
});

test("OG-S24: a stalls stuck.md lists the worktree head next to the recorded head when they differ", async () => {
  const { root, stateFile, commit, read, head } = gitFixture();
  const recorded = frontmatter(readFileSync(stateFile, "utf8")).head;
  await applyStuck(root, read(), ports, "stalls", "2 seat restarts.");
  const quiet = readFileSync(join(sliceDir(root, "m1", "s1"), "stuck.md"), "utf8");
  assert.doesNotMatch(quiet, /Worktree head/, "no line while the heads match");
  commit(1);
  await applyStuck(root, read(), ports, "stalls", "2 seat restarts.");
  const report = readFileSync(join(sliceDir(root, "m1", "s1"), "stuck.md"), "utf8");
  assert.match(report, new RegExp(`- Worktree head: ${head().slice(0, 7)} \\(recorded head: ${recorded.slice(0, 7)}\\)`));
});
