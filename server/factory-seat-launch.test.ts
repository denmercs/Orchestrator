import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { DEFAULT_PHASES } from "../shared/pipeline";
import type { StoryContext } from "../shared/story-method";
import { sliceDir } from "./factory-layout";
import { launcher } from "./factory-seat-launch";
import type { TickPaseo } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { memoryArm } from "./holdout";
import { missionHooks } from "./mission-hooks";
import { citationHash, type Note, writeNote } from "./memory";
import { routeTrialFor } from "./model-routing";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = "export const a = 1;\nexport const b = 2;";

function note(over: Partial<Note>): Note {
  return {
    slug: "x",
    type: "fact",
    steps: [],
    area: null,
    files: [],
    citations: [],
    verified_at: null,
    last_used: null,
    status: "active",
    learned_in: [],
    supports: [],
    supersedes: [],
    superseded_by: [],
    globs: [],
    category: null,
    count: 0,
    evidence: [],
    extra: {},
    body: "",
    ...over,
  };
}

type Routing = { orchestrator?: boolean; mission?: string; pipeline?: string; manager?: string; storyId?: string; state?: string; arm?: "holdout"; highRisk?: boolean; secondProfile?: string; reviewProvider?: string };

const CLAUDE_PROFILES = [
  { id: "c-sonnet", name: "Sonnet", provider: "claude", model: "claude-sonnet-5-5" },
  { id: "c-opus", name: "Opus", provider: "claude", model: "claude-opus-5-5" },
  { id: "a-opus", name: "AOpus", provider: "antigravity", model: "claude-opus-5-5" },
];

function makeFixture(opts: { repoDir?: boolean; arm?: "memory" | "holdout"; routing?: Routing; related?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fsl-")));
  roots.push(root);
  const memoryRoot = opts.repoDir ? join(root, "repo") : root;
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  mkdirSync(join(worktree, "server"), { recursive: true });
  if (opts.repoDir) mkdirSync(memoryRoot, { recursive: true });

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: worktree });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(worktree, "server", "a.ts"), SOURCE, "utf8");
  git("add", "server/a.ts");
  git("commit", "-q", "-m", "work");

  // A story in an initiative folder, with an earlier merged story that names the same file, is the related-story case.
  const stories = join(worktree, ".harness", "initiatives", "init", "phases", "p1", "stories");
  if (opts.related) {
    mkdirSync(stories, { recursive: true });
    writeFileSync(join(stories, "S0.md"), "---\nid: S0\nstatus: merged\nmerged_at: 2026-01-01T00:00:00Z\npr: #7\n---\n\nTouches server/a.ts.\n", "utf8");
  }
  const storyFile = opts.related ? join(stories, "S1.md") : join(worktree, ".harness", "story.md");
  writeFileSync(
    storyFile,
    `---\nid: S1\ntitle: Rework server-harness loader\nstatus: planning\n${opts.arm ?? opts.routing?.arm ? `memory_arm: ${opts.arm ?? opts.routing?.arm}\n` : ""}---\n\n${opts.related ? "Ship it in server/a.ts." : "Ship it."}\n`,
    "utf8",
  );
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    opts.routing?.state ?? "# S1\n\n## Status\nstarting\n\n## Plan\n**Files:** `server/a.ts`\n",
    "utf8",
  );

  // A secondReview block over server/ makes the committed server/a.ts a high-risk change.
  if (opts.routing?.highRisk) {
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["server/**"], profile: opts.routing.secondProfile ?? "c-opus" } }), "utf8");
  }
  const mission = opts.routing?.mission ?? "m1";
  const missionDir = join(root, ".harness", "factory", "missions", mission);
  mkdirSync(missionDir, { recursive: true });
  if (opts.routing?.manager !== undefined) writeFileSync(join(root, ".harness", "factory", "manager.md"), opts.routing.manager, "utf8");
  if (opts.routing?.orchestrator) writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }), "utf8");
  if (opts.routing?.pipeline) writeFileSync(join(missionDir, "pipeline.json"), opts.routing.pipeline, "utf8");
  const dir = sliceDir(root, mission, "s1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(root, ".harness", "factory", "missions", mission, "mission.md"),
    `${opts.repoDir ? `---\nrepo: ${memoryRoot}\n---\n` : ""}Outcome: ship.\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "state.md"),
    `---\nphase: build\nrun: on\nworktree: ${worktree}\nstory: ${storyFile}\n---\n`,
    "utf8",
  );

  const slice: FactorySlice = {
    id: "s1",
    mission,
    state: parseSliceState(frontmatter(readFileSync(join(dir, "state.md"), "utf8"))),
    spec: "Rework server-harness loader",
    design: "",
    proof: "",
  };

  const created: { prompt: string; labels: Record<string, string>; title: string; provider?: string }[] = [];
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        created.push({ prompt: spec.prompt, labels: spec.labels, title: spec.title, provider: spec.config?.provider });
        return { id: `a-${created.length}` };
      },
      list: async () => ({ entries: [] }),
    },
    steps: {
      api: { config: { get: async () => ({ config: { daemon: { agentProfiles: opts.routing ? CLAUDE_PROFILES : [] } } }) } } as never,
      readPipeline: async () => ({
        phases: opts.routing ? DEFAULT_PHASES.map((phase) => (phase.id === "implement" ? { ...phase, profile: "c-sonnet" } : phase.id === "review" ? { ...phase, profile: "c-opus" } : phase)) : DEFAULT_PHASES,
        sources: [],
      }),
      readAgentConfig: async () => (opts.routing?.reviewProvider ? { ...FALLBACK_AGENT_CONFIG, provider: opts.routing.reviewProvider } : FALLBACK_AGENT_CONFIG),
    },
  };

  const ctx: StoryContext = {
    id: opts.routing?.storyId ?? "S1",
    title: "Rework server-harness loader",
    body: "Keep server-harness clean.",
    ticketKey: null,
    ticketUrl: null,
    storyFile,
    storiesDir: null,
    phaseLabel: null,
    phaseTitle: null,
    architectureFile: null,
    initiativeTitle: null,
    initiativeFile: null,
    branch: "s1",
    base: "origin/main",
  };

  const launch = launcher(root, slice, ports, ctx);
  return { root, memoryRoot, worktree, storyFile, created, launch, slice };
}

function seedFixtureMemory(memoryRoot: string, factCount = 1) {
  writeNote(memoryRoot, note({ type: "area", slug: "server-harness", globs: ["server/**"], body: "\nServer area.\n" }));
  for (let i = 0; i < factCount; i++) {
    writeNote(
      memoryRoot,
      note({
        slug: `loader-fact-${String(i).padStart(2, "0")}`,
        area: "server-harness",
        files: ["server/a.ts"],
        citations: [{ path: "server/a.ts", from: 1, to: 2, hash: citationHash(SOURCE.split("\n")) }],
        body: `\nLoader fact ${i}: reads a and b together.\n`,
      }),
    );
  }
}

test("launcher names the missing steps port instead of failing later on undefined", () => {
  // A handle that can't run loop steps has no `steps`; the launcher must refuse it up front.
  assert.throws(() => launcher("/nowhere", {} as FactorySlice, {} as TickPaseo, {} as never), /ports\.steps is missing/);
});

test("launcher is a clean no-op when .harness/memory/ is absent", async () => {
  const fx = makeFixture();

  for (const step of ["plan", "implement", "review"] as const) {
    const res = await fx.launch(step, 1);
    assert.equal(res.kind, "restarted");
  }

  assert.equal(fx.created.length, 3);
  for (const run of fx.created) {
    assert.doesNotMatch(run.prompt, /## Memory brief/);
    assert.equal(run.labels["loop-brief"], undefined);
  }
  const meta = frontmatter(readFileSync(fx.storyFile, "utf8"));
  assert.equal(meta.memory_arm, undefined);
  assert.equal(meta.memory_loaded, undefined);
  assert.equal(meta.skill_warnings ?? "", "");
});

test("launcher injects matching memory brief for Plan, Implement, and Review from the slice repo root", async () => {
  const fx = makeFixture({ repoDir: true, arm: "memory" });
  seedFixtureMemory(fx.memoryRoot, 1);
  writeNote(
    fx.memoryRoot,
    note({
      type: "correction",
      category: "testing",
      slug: "mock-clock",
      area: "server-harness",
      count: 3,
      body: "\nMock the clock in factory tests.\n",
    }),
  );

  for (const step of ["plan", "implement", "review"] as const) {
    const res = await fx.launch(step, 1);
    assert.equal(res.kind, "restarted");
  }

  assert.equal(fx.created.length, 3);
  for (const run of fx.created) {
    assert.match(run.prompt, /## Memory brief/);
    assert.match(run.prompt, /Loader fact 0: reads a and b together\./);
    assert.equal(run.labels["loop-brief"], "2");
  }
  // Plan also receives Known mistakes; Implement and Review do not.
  assert.match(fx.created[0].prompt, /## Known mistakes[\s\S]*Mock the clock in factory tests\. \(×3\)/);
  assert.doesNotMatch(fx.created[1].prompt, /## Known mistakes/);
  assert.doesNotMatch(fx.created[2].prompt, /## Known mistakes/);

  const meta = frontmatter(readFileSync(fx.storyFile, "utf8"));
  assert.match(meta.memory_loaded ?? "", /notes\/loader-fact-00/);
  assert.equal(meta.skill_warnings ?? "", "");
});

test("launcher respects per-step brief line caps (Plan <= 8, Implement/Review <= 12)", async () => {
  const fx = makeFixture({ arm: "memory" });
  seedFixtureMemory(fx.memoryRoot, 20);

  await fx.launch("plan", 1);
  await fx.launch("implement", 1);
  await fx.launch("review", 1);

  const briefLines = (prompt: string) => prompt.split("## Memory brief\n")[1].split("\nNotes in")[0].split("\n");
  assert.equal(briefLines(fx.created[0].prompt).length, 8);
  assert.equal(fx.created[0].labels["loop-brief"], "8");
  assert.equal(briefLines(fx.created[1].prompt).length, 12);
  assert.equal(fx.created[1].labels["loop-brief"], "12");
  assert.equal(briefLines(fx.created[2].prompt).length, 12);
  assert.equal(fx.created[2].labels["loop-brief"], "12");
});

test("launcher does not crash when .harness/memory is unreadable or contains broken notes", async () => {
  // Case 1: .harness/memory is a plain file instead of a directory (causes readMemory/autoOff to fail).
  const corrupt = makeFixture({ arm: "memory" });
  mkdirSync(join(corrupt.memoryRoot, ".harness"), { recursive: true });
  writeFileSync(join(corrupt.memoryRoot, ".harness", "memory"), "not-a-directory", "utf8");

  const corruptRes = await corrupt.launch("plan", 1);
  assert.equal(corruptRes.kind, "restarted");
  assert.doesNotMatch(corrupt.created[0].prompt, /## Memory brief/);
  assert.equal(corrupt.created[0].labels["loop-brief"], undefined);
  assert.match(frontmatter(readFileSync(corrupt.storyFile, "utf8")).skill_warnings ?? "", /memory /);

  // Case 2: valid memory alongside a malformed note still injects the valid brief and records a warning.
  const partial = makeFixture({ arm: "memory" });
  seedFixtureMemory(partial.memoryRoot, 1);
  writeFileSync(join(partial.memoryRoot, ".harness", "memory", "notes", "broken.md"), "not frontmatter", "utf8");

  const partialRes = await partial.launch("plan", 1);
  assert.equal(partialRes.kind, "restarted");
  assert.match(partial.created[0].prompt, /## Memory brief/);
  assert.match(partial.created[0].prompt, /Loader fact 0: reads a and b together\./);
  assert.match(frontmatter(readFileSync(partial.storyFile, "utf8")).skill_warnings ?? "", /unreadable note/);
});

test("launcher skips the memory brief for a holdout story and labels loop-arm: holdout", async () => {
  const fx = makeFixture({ arm: "holdout" });
  seedFixtureMemory(fx.memoryRoot, 1);
  writeFrontmatter(fx.storyFile, { memory_step_loaded: "notes/stale" });

  const res = await fx.launch("plan", 1);
  assert.equal(res.kind, "restarted");
  assert.doesNotMatch(fx.created[0].prompt, /## Memory brief/);
  assert.equal(fx.created[0].labels["loop-brief"], undefined);
  assert.equal(fx.created[0].labels["loop-arm"], "holdout");
  assert.equal(frontmatter(readFileSync(fx.storyFile, "utf8")).memory_step_loaded ?? "", "");
});

test("launcher gives only Plan the related story, and a holdout story records it unshown", async () => {
  const shown = makeFixture({ arm: "memory", related: true });
  await shown.launch("plan", 1);
  await shown.launch("implement", 1);
  assert.match(shown.created[0].prompt, /## Previous related story\n- S0 merged #7/);
  assert.doesNotMatch(shown.created[1].prompt, /## Previous related story/);
  assert.equal(frontmatter(readFileSync(shown.storyFile, "utf8")).related_shown, "true");

  const held = makeFixture({ arm: "holdout", related: true });
  await held.launch("plan", 1);
  assert.doesNotMatch(held.created[0].prompt, /## Previous related story/);
  assert.equal(frontmatter(readFileSync(held.storyFile, "utf8")).related_shown, "false");
});

// A story id whose bucket trials Implement one rung stronger, so a seat that routes shows it.
const strongerFor = (mission: string) => {
  for (let n = 1; ; n++) {
    const trial = routeTrialFor(`${mission}/S${n}`);
    if (memoryArm(`${mission}/S${n}`) !== "holdout" && trial?.step === "implement" && trial.dir === "stronger") return `S${n}`;
  }
};
const REA_PIPELINE = JSON.stringify({ steps: { implement: { provider: "antigravity/claude-sonnet-5-5" } } });

async function routedImplement(routing: Routing) {
  const fx = makeFixture({ routing: { storyId: strongerFor(routing.mission ?? "m1"), ...routing } });
  const res = await fx.launch("implement", 1);
  assert.equal(res.kind, "restarted");
  return { provider: fx.created[0].provider, trial: frontmatter(readFileSync(fx.storyFile, "utf8")).route_trial };
}

test("seat routing: an unpinned Orchestrator seat trials a neighbour over its pipeline's phase profile, and records it", async () => {
  // Arrange + Act: Implement is pinned to Sonnet by the pipeline; this story's bucket trials it one rung stronger.
  const run = await routedImplement({ orchestrator: true });
  // Assert
  assert.equal(run.provider, "claude/claude-opus-5-5");
  assert.equal(JSON.parse(run.trial ?? "null").profile, "c-opus");
});

test("seat routing: a non-Orchestrator slice and a seat with seat_route_ladder off keep the phase profile and write no trial", async () => {
  // Act
  const other = await routedImplement({});
  const off = await routedImplement({ orchestrator: true, manager: "---\nseat_route_ladder: off\n---\n" });
  // Assert: both start on the pipeline's Sonnet.
  for (const run of [other, off]) {
    assert.equal(run.provider, "claude/claude-sonnet-5-5");
    assert.equal(run.trial, undefined);
  }
});

test("seat routing: a mission that pins its models keeps its pinned model and writes no trial", async () => {
  // Act
  const run = await routedImplement({ orchestrator: true, mission: "quickpress-rea", pipeline: REA_PIPELINE });
  // Assert
  assert.equal(run.provider, "antigravity/claude-sonnet-5-5");
  assert.equal(run.trial, undefined);
});

test("launcher: mission hooks give the seat lines", async () => {
  // Arrange: a registered mission and an unregistered one, each launching its builder seat.
  const registered = makeFixture({ routing: { mission: "quickpress-rea", pipeline: REA_PIPELINE } });
  const plain = makeFixture({ routing: {} });
  const lines = missionHooks("quickpress-rea")?.seatLines?.(registered.slice, "builder", false) ?? [];
  assert.ok(lines.length > 0);
  // Act
  await registered.launch("implement", 1);
  await plain.launch("implement", 1);
  // Assert: the registered mission's prompt carries every hook line, the unregistered one none.
  for (const line of lines) {
    assert.ok(registered.created[0].prompt.includes(line), `missing: ${line.slice(0, 40)}`);
    assert.ok(!plain.created[0].prompt.includes(line), `leaked: ${line.slice(0, 40)}`);
  }
});

const REVIEW_PIPELINE = JSON.stringify({ steps: { review: { provider: "antigravity/gemini-4-neon" } } });

test("launcher: mission hooks keep the Review round 2 provider", async () => {
  // Arrange: the pipeline pins Review to Neon; the step's own config says Helium.
  const reviewProvider = missionHooks("wiscodes-quickpress")?.reviewR2Provider;
  assert.ok(reviewProvider);
  const reviewOn = async (mission: string, round: number) => {
    const fx = makeFixture({ routing: { mission, pipeline: REVIEW_PIPELINE, reviewProvider } });
    assert.equal((await fx.launch("review", round)).kind, "restarted");
    return fx.created[0].provider;
  };
  // Act + Assert: only the hook's mission keeps it, and only at round 2.
  assert.equal(await reviewOn("wiscodes-quickpress", 2), reviewProvider);
  assert.equal(await reviewOn("wiscodes-quickpress", 1), "antigravity/gemini-4-neon");
  assert.equal(await reviewOn("quickpress-rea", 2), "antigravity/gemini-4-neon");
});

// A docs-exempt story is small; a feature over five files is not.
const SMALL_STATE = "# S1\n\n## Status\nstarting\n\n## Plan\n**Shape:** bugfix — why\n**Files:**\n- `server/a.ts`\n\n## Proof\n\n**Exempt:** docs\n";
const BIG_STATE = "# S1\n\n## Status\nstarting\n\n## Plan\n**Shape:** feature — why\n**Files:**\n- `server/a.ts`\n- `b.ts`\n- `c.ts`\n- `d.ts`\n- `e.ts`\n";

async function routedStep(step: "implement" | "review", round: number, routing: Routing) {
  const fx = makeFixture({ routing: { orchestrator: true, ...routing } });
  const res = await fx.launch(step, round);
  assert.equal(res.kind, "restarted");
  const meta = frontmatter(readFileSync(fx.storyFile, "utf8"));
  return { provider: fx.created[0].provider, trial: meta.route_trial, small: meta.seat_route_small, r2: meta.seat_route_r2 };
}

test("seat routing: a small story's Implement runs on Sonnet with no trial, its Review r1 on Opus, and it is marked small", async () => {
  // Arrange: a story whose bucket would trial Implement one rung stronger, but the Plan is small.
  const storyId = strongerFor("m1");
  // Act
  const implement = await routedStep("implement", 1, { storyId, state: SMALL_STATE });
  const review = await routedStep("review", 1, { storyId, state: SMALL_STATE });
  // Assert
  assert.equal(implement.provider, "claude/claude-sonnet-5-5");
  assert.equal(implement.trial, undefined);
  assert.equal(implement.small, "true");
  assert.equal(review.provider, "claude/claude-opus-5-5");
  assert.equal(review.small, "true");
});

test("seat routing: Review round 2 starts one rung cheaper and is marked, round 1 is not", async () => {
  // Act
  const r1 = await routedStep("review", 1, { state: BIG_STATE });
  const r2 = await routedStep("review", 2, { state: BIG_STATE });
  // Assert
  assert.equal(r1.provider, "claude/claude-opus-5-5");
  assert.equal(r1.r2, undefined);
  assert.equal(r2.provider, "claude/claude-sonnet-5-5");
  assert.equal(r2.r2, "c-sonnet");
});

test("seat routing: a high-risk story's Review round 2 stays on Opus and its small story keeps its own profile", async () => {
  // Act: the branch touches a secondReview path, so neither lever applies.
  const r2 = await routedStep("review", 2, { state: BIG_STATE, highRisk: true });
  const small = await routedStep("implement", 1, { state: SMALL_STATE, highRisk: true });
  // Assert
  assert.equal(r2.provider, "claude/claude-opus-5-5");
  assert.equal(r2.r2, undefined);
  assert.equal(small.small, undefined);
});

test("seat routing: a pinned mission and a holdout story get neither the small nor the round 2 lever", async () => {
  // Act
  const pinned = await routedStep("review", 2, { mission: "quickpress-rea", pipeline: JSON.stringify({ steps: { review: { provider: "antigravity/claude-sonnet-5-5" } } }), state: SMALL_STATE });
  const holdout = await routedStep("review", 2, { arm: "holdout", state: SMALL_STATE });
  // Assert: the pin keeps its model; the holdout keeps the phase's Opus.
  assert.equal(pinned.provider, "antigravity/claude-sonnet-5-5");
  assert.equal(holdout.provider, "claude/claude-opus-5-5");
  for (const run of [pinned, holdout]) {
    assert.equal(run.small, undefined);
    assert.equal(run.r2, undefined);
  }
});

test("seat routing: seat_route_small off and seat_route_r2 off each restore today's behaviour for their lever", async () => {
  // Act
  const storyId = strongerFor("m1");
  const small = await routedStep("implement", 1, { storyId, state: SMALL_STATE, manager: "---\nseat_route_small: off\n---\n" });
  const r2 = await routedStep("review", 2, { state: BIG_STATE, manager: "---\nseat_route_r2: off\n---\n" });
  // Assert: small off leaves the ladder trial in place (stronger = Opus); r2 off keeps Opus.
  assert.equal(small.small, undefined);
  assert.equal(small.provider, "claude/claude-opus-5-5");
  assert.equal(r2.r2, undefined);
  assert.equal(r2.provider, "claude/claude-opus-5-5");
});

test("seat routing: a second Review keeps the secondReview profile's model under a mission pin", async () => {
  // Arrange: the mission pins Review to Sonnet; the repo's secondReview profile is an allowed Opus.
  const pipeline = JSON.stringify({ steps: { review: { provider: "antigravity/claude-sonnet-5-5" } } });
  const fx = makeFixture({ routing: { orchestrator: true, mission: "quickpress-rea", pipeline, highRisk: true, secondProfile: "a-opus" } });
  // Act
  const res = await fx.launch("review", 1, { second: { profile: "a-opus", paths: ["server/a.ts"] } });
  // Assert
  assert.equal(res.kind, "restarted");
  assert.equal(fx.created[0].provider, "antigravity/claude-opus-5-5");
});

test("seat routing: a second Review at Review round 2 stays on its profile instead of stepping down", async () => {
  // Arrange: no secondReview paths on the branch, so the r2 step-down would apply to any other round 2 Review.
  const fx = makeFixture({ routing: { orchestrator: true, state: BIG_STATE } });
  // Act
  await fx.launch("review", 2, { second: { profile: "c-opus", paths: ["server/a.ts"] } });
  // Assert: Opus, not the step-down's Sonnet, and no step-down mark.
  assert.equal(fx.created[0].provider, "claude/claude-opus-5-5");
  assert.equal(frontmatter(readFileSync(fx.storyFile, "utf8")).seat_route_r2, undefined);
});

test("a restarted second Review (the story has second_review, no extra.second) is still the second Review", async () => {
  // Arrange: the second Review's session died; the restart names no `second`.
  const fx = makeFixture({ routing: { orchestrator: true, state: BIG_STATE, highRisk: true } });
  writeFrontmatter(fx.storyFile, { second_review: "Opus" });
  // Act
  await fx.launch("review", 1, { attempt: 1 });
  // Assert
  assert.match(fx.created[0].title, /Second review/);
  assert.equal(fx.created[0].provider, "claude/claude-opus-5-5");
});
