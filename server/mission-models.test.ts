import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { AgentProfile } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { sliceDir } from "./factory/layout";
import { runFactoryTick, type TickPaseo } from "./factory/tick";
import {
  QUICKPRESS_REA_MISSION,
  guardMissionSeat,
  missionManagerModels,
  missionModelRefusal,
  missionSeatModel,
  missionStepModel,
} from "./mission-models";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// The quickpress-rea mission's pipeline.json as the factory has it.
const PIPELINE = {
  steps: {
    plan: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" },
    diagnose: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" },
    review: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" },
    implement: { provider: "cursor/composer-2.5" },
    fix: { provider: "cursor/composer-2.5" },
  },
  seats: { reviewer: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" } },
};

// The daemon's profiles: the two quickpress-rea ones, plus the product defaults that used to win (Opus, Grok) and Claude.
const neon: AgentProfile = { id: "p_neon", name: "Gemini 4 Neon", provider: "cursor", model: "gemini-4-neon", modeId: "agent", thinkingOptionId: "medium", featureValues: { auto_accept: true, fast: "false" } };
const coder: AgentProfile = { id: "p_coder", name: "Business - Coder", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "medium", featureValues: { auto_accept: true, fast: "false" } };
const opus: AgentProfile = { id: "p_opus", name: "Cursor Opus deep", provider: "cursor", model: "claude-opus-5-5" };
const grok: AgentProfile = { id: "p_grok", name: "Business - Thinker", provider: "cursor", model: "grok-4.7" };
const claudeDeep: AgentProfile = { id: "p_cdeep", name: "Deep", provider: "claude", model: "claude-opus-5-5" };
const PROFILES = [opus, grok, claudeDeep, neon, coder];

const NEON = { provider: "cursor/gemini-4-neon", modeId: "agent", thinkingOptionId: "medium", featureValues: { auto_accept: true, fast: "false" } };
const COMPOSER = { provider: "cursor/composer-2.5", modeId: "agent", thinkingOptionId: "medium", featureValues: { auto_accept: true, fast: "false" } };

function factoryRoot(pipeline: unknown = PIPELINE, mission: string = QUICKPRESS_REA_MISSION) {
  const root = mkdtempSync(join(tmpdir(), "mission-models-"));
  roots.push(root);
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", mission, "mission.md"), "Outcome: one slice lands.\n");
  if (pipeline !== null) {
    put(join(home, "missions", mission, "pipeline.json"), typeof pipeline === "string" ? pipeline : JSON.stringify(pipeline, null, 2));
  }
  return root;
}

const configOf = (model: ReturnType<typeof missionStepModel>) => {
  assert.ok(model && "config" in model, `expected a config, got ${JSON.stringify(model)}`);
  return model.config;
};

test("quickpress-rea Plan, Diagnose and Review resolve to Gemini 4 Neon, medium thinking, fast off", () => {
  const root = factoryRoot();
  for (const step of ["plan", "diagnose", "review"] as const) {
    assert.deepEqual(configOf(missionStepModel(root, QUICKPRESS_REA_MISSION, step, PROFILES)), NEON, step);
  }
});

test("quickpress-rea Implement, Fix and every other step resolve to Composer 2.5, medium thinking, fast off", () => {
  const root = factoryRoot();
  for (const step of ["implement", "fix", "pr"] as const) {
    assert.deepEqual(configOf(missionStepModel(root, QUICKPRESS_REA_MISSION, step, PROFILES)), COMPOSER, step);
  }
});

test("quickpress-rea seats: the reviewer on Gemini 4 Neon, QA (Test), builder and design on Composer 2.5", () => {
  const root = factoryRoot();
  assert.deepEqual(configOf(missionSeatModel(root, QUICKPRESS_REA_MISSION, "reviewer", PROFILES)), NEON);
  for (const role of ["qa", "builder", "design"]) {
    assert.deepEqual(configOf(missionSeatModel(root, QUICKPRESS_REA_MISSION, role, PROFILES)), COMPOSER, role);
  }
});

test("with no daemon profiles the mission file still names the model, with medium thinking and fast off", () => {
  const root = factoryRoot();
  assert.deepEqual(configOf(missionStepModel(root, QUICKPRESS_REA_MISSION, "plan", [])), {
    provider: "cursor/gemini-4-neon",
    thinkingOptionId: "medium",
    featureValues: { fast: "false" },
  });
  assert.deepEqual(configOf(missionStepModel(root, QUICKPRESS_REA_MISSION, "implement", [])), {
    provider: "cursor/composer-2.5",
    thinkingOptionId: "medium",
    featureValues: { fast: "false" },
  });
});

test("other missions are untouched: no mission model, so their own defaults apply", () => {
  for (const mission of ["hearthplay-e4", "gihimo", "orchestrator", "quickpress", "m1"]) {
    const root = factoryRoot(PIPELINE, mission);
    assert.equal(missionStepModel(root, mission, "plan", PROFILES), null, mission);
    assert.equal(missionSeatModel(root, mission, "reviewer", PROFILES), null, mission);
    assert.doesNotThrow(() => guardMissionSeat(mission, { provider: "cursor/grok-4.7" }, "reviewer"));
  }
});

test("wiscodes-quickpress reads its pipeline.json for steps and seats including qa/builder on gemini-helium", () => {
  const qpPipeline = {
    steps: {
      plan: { provider: "antigravity/claude-opus-5-5", thinkingOptionId: "medium", modeId: "full-access" },
      diagnose: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
      review: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium", modeId: "full-access" },
      implement: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
      fix: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
    },
    seats: {
      manager: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
      reviewer: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium", modeId: "full-access" },
      builder: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
      qa: { provider: "antigravity/gemini-helium", thinkingOptionId: "medium", modeId: "full-access" },
    },
  };
  const root = factoryRoot(qpPipeline, "wiscodes-quickpress");
  assert.equal(configOf(missionStepModel(root, "wiscodes-quickpress", "plan", [])).provider, "antigravity/claude-opus-5-5");
  for (const step of ["implement", "fix", "diagnose"] as const) {
    assert.equal(configOf(missionStepModel(root, "wiscodes-quickpress", step, [])).provider, "antigravity/gemini-helium", step);
  }
  assert.equal(configOf(missionStepModel(root, "wiscodes-quickpress", "review", [])).provider, "antigravity/gemini-4-neon");
  for (const role of ["qa", "builder", "manager"] as const) {
    assert.equal(configOf(missionSeatModel(root, "wiscodes-quickpress", role, [])).provider, "antigravity/gemini-helium", role);
  }
  assert.equal(configOf(missionSeatModel(root, "wiscodes-quickpress", "reviewer", [])).provider, "antigravity/gemini-4-neon");
});

test("quickpress-rea refuses, never falls back, when pipeline.json is missing, broken or names a model outside the allowed two", () => {
  assert.match(String((missionStepModel(factoryRoot(null), QUICKPRESS_REA_MISSION, "plan", PROFILES) as { refused: string }).refused), /no readable/);
  assert.match(String((missionStepModel(factoryRoot("{ nope"), QUICKPRESS_REA_MISSION, "plan", PROFILES) as { refused: string }).refused), /no readable/);
  const grokReview = factoryRoot({ ...PIPELINE, steps: { ...PIPELINE.steps, review: { provider: "cursor/grok-4.7" } } });
  assert.match((missionStepModel(grokReview, QUICKPRESS_REA_MISSION, "review", PROFILES) as { refused: string }).refused, /grok-4\.7 is not allowed/);
  const opusPlan = factoryRoot({ ...PIPELINE, steps: { ...PIPELINE.steps, plan: { provider: "claude/claude-opus-5-5" } } });
  assert.match((missionStepModel(opusPlan, QUICKPRESS_REA_MISSION, "plan", PROFILES) as { refused: string }).refused, /claude-opus-5-5 is not allowed/);
  const highThinking = factoryRoot({ ...PIPELINE, seats: { reviewer: { provider: "cursor/gemini-4-neon", thinkingOptionId: "high" } } });
  assert.match((missionSeatModel(highThinking, QUICKPRESS_REA_MISSION, "reviewer", PROFILES) as { refused: string }).refused, /thinking high/);
});

test("the guard refuses Opus, Sonnet, Grok, wrong thinking and fast mode for quickpress-rea, and logs why", () => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
  try {
    for (const config of [
      { provider: "cursor/claude-opus-5-5" },
      { provider: "claude/claude-opus-5-5", modeId: "auto" },
      { provider: "claude/claude-sonnet-5-5", modeId: "auto" },
      { provider: "cursor/grok-4.7", thinkingOptionId: "medium" },
      { provider: "cursor/gemini-4-neon" },
      { provider: "cursor/gemini-4-neon", thinkingOptionId: "high" },
      { provider: "cursor/composer-2.5", thinkingOptionId: "medium", featureValues: { fast: "true" } },
      { provider: "cursor/composer-2.5", thinkingOptionId: "medium", featureValues: { fast: true } },
    ]) {
      assert.throws(() => guardMissionSeat(QUICKPRESS_REA_MISSION, config, "reviewer on slice s1"), /refused to start quickpress-rea/, config.provider);
    }
  } finally {
    console.warn = warn;
  }
  assert.equal(warned.length, 8);
  assert.match(warned[3], /grok-4\.7 is not allowed/);
  assert.equal(missionModelRefusal(NEON), null);
  assert.equal(missionModelRefusal(COMPOSER), null);
});

// A quickpress-rea slice in a product worktree (not Orchestrator, not gihimo), where the product Plan/Review defaults
// (Cursor Opus, Grok) used to win.
function reaSlice(state: string, phase: string) {
  const root = factoryRoot();
  const worktree = join(root, "wt");
  put(join(worktree, "package.json"), JSON.stringify({ name: "quickpress" }));
  const stateFile = join(sliceDir(root, QUICKPRESS_REA_MISSION, "s1"), "state.md");
  put(join(sliceDir(root, QUICKPRESS_REA_MISSION, "s1"), "spec.md"), "Add the widget.\n");
  put(stateFile, `---\nphase: ${phase}\nrun: on\nworktree: ${worktree}\n${state}\n---\n`);
  return { root, worktree, stateFile };
}

function withStory(ctx: ReturnType<typeof reaSlice>, story: string, marker: string) {
  const file = join(ctx.root, "story.md");
  put(file, `---\ntitle: Widget\nstatus: todo\n${story}\n---\n\nAdd the widget.\n`);
  put(join(ctx.worktree, ".harness", "state.md"), `# S\n\n## Status\n${marker}\n\n## Cycles\n- [x] Cycle 1 — part 1\n`);
  writeFileSync(ctx.stateFile, readFileSync(ctx.stateFile, "utf8").replace("---\n", `---\nstory: ${file}\n`));
}

function fakePaseo(known: Record<string, { status: string }> = {}, list = PROFILES) {
  const created: { config: unknown; labels: Record<string, string> }[] = [];
  const paseo: TickPaseo = {
    steps: {
      api: { config: { get: async () => ({ config: { agentProfiles: list } }) } } as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      // What the Hearthplay fallback hands a non-Hearthplay mission: the runner's deep tier.
      readAgentConfig: async () => ({ provider: "claude/claude-opus-5-5", modeId: "auto" }),
    },
    commit: async () => true,
    agents: {
      ref: (id) => ({ refresh: async () => (known[id] ? { agent: known[id] } : null) }),
      create: async (request) => {
        created.push({ config: request.config, labels: request.labels });
        const id = `new-${created.length}`;
        known[id] = { status: "running" };
        return { id };
      },
    },
    profiles: async () => ({ list, runnerProfileId: "p_cdeep" }),
  };
  return { paseo, created };
}

for (const followUp of [false, true]) {
  test(`a quickpress-rea ${followUp ? "follow-up " : ""}ship slice starts Plan on Gemini 4 Neon, not Opus`, async () => {
    const ctx = reaSlice(`kind: ship${followUp ? "\nfollow_up_of: s0" : ""}`, "build");
    withStory(ctx, "", "todo");
    const { paseo, created } = fakePaseo();
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created.length, 1);
    assert.equal(created[0].labels["loop-step"], "plan", JSON.stringify(created[0]));
    assert.deepEqual(created[0].config, NEON);
  });

  // An REA scout runs no Plan: the tick's builder seat captures in build.
  test(`a quickpress-rea ${followUp ? "follow-up " : ""}scout's builder seat starts on Composer 2.5, not a Claude or Grok fallback`, async () => {
    const ctx = reaSlice(`kind: scout${followUp ? "\nfollow_up_of: s0" : ""}`, "build");
    withStory(ctx, "", "todo");
    const { paseo, created } = fakePaseo();
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created.length, 1);
    assert.equal(created[0].labels.seat, "builder");
    assert.deepEqual(created[0].config, COMPOSER);
  });
}

test("another mission's product slice still starts Plan on the product default (Cursor Opus)", async () => {
  const ctx = reaSlice("kind: ship", "build");
  // The same slice under mission m1: move the slice folder's mission by writing it fresh.
  const other = join(ctx.root, ".harness", "factory", "missions", "m1");
  put(join(other, "mission.md"), "Outcome: one slice lands.\n");
  put(join(other, "slices", "s1", "spec.md"), "Add the widget.\n");
  const story = join(ctx.root, "story-m1.md");
  put(story, "---\ntitle: Widget\nstatus: todo\n---\n\nAdd the widget.\n");
  put(join(other, "slices", "s1", "state.md"), `---\nphase: build\nrun: on\nkind: ship\nstory: ${story}\nworktree: ${ctx.worktree}\n---\n`);
  rmSync(join(ctx.root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION), { recursive: true, force: true });
  put(join(ctx.worktree, ".harness", "state.md"), "# S\n\n## Status\ntodo\n");
  const { paseo, created } = fakePaseo();
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created[0].labels["loop-step"], "plan");
  assert.deepEqual(created[0].config, { provider: "cursor/claude-opus-5-5" });
});

for (const followUp of [false, true]) {
  test(`a quickpress-rea ${followUp ? "follow-up " : ""}scout entering review starts Review on Gemini 4 Neon, not Grok`, async () => {
    const ctx = reaSlice(`kind: scout${followUp ? "\nfollow_up_of: s0" : ""}`, "review");
    withStory(ctx, "step: implement\nround: 1\nagent: i-1\nstatus: implementing", "test-done");
    const { paseo, created } = fakePaseo({ "i-1": { status: "idle" } });
    assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
    assert.equal(created[0].labels["loop-step"], "review");
    assert.equal(created[0].labels.seat, "reviewer");
    assert.deepEqual(created[0].config, NEON);
  });
}

test("a quickpress-rea ship slice's Implement starts on Composer 2.5", async () => {
  const ctx = reaSlice("kind: ship\nagent: p-1\nseat: builder", "build");
  withStory(ctx, "step: plan\nround: 1\nagent: p-1\nstatus: planning", "plan-done");
  const { paseo, created } = fakePaseo({ "p-1": { status: "idle" } });
  assert.deepEqual(await runFactoryTick(ctx.root, paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(created[0].labels["loop-step"], "implement");
  assert.deepEqual(created[0].config, COMPOSER);
});

test("a quickpress-rea Plan whose pipeline.json names Grok is refused and logged, and no seat starts", async () => {
  const ctx = reaSlice("kind: ship", "build");
  writeFileSync(
    join(ctx.root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "pipeline.json"),
    JSON.stringify({ ...PIPELINE, steps: { ...PIPELINE.steps, plan: { provider: "cursor/grok-4.7" } } }),
  );
  withStory(ctx, "", "todo");
  const { paseo, created } = fakePaseo();
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
  let result: Awaited<ReturnType<typeof runFactoryTick>>;
  try {
    result = await runFactoryTick(ctx.root, paseo);
  } finally {
    console.warn = warn;
  }
  assert.equal(created.length, 0);
  assert.equal(result.kind, "waiting");
  assert.match((result as { why: string }).why, /model refused: .*grok-4\.7 is not allowed/);
  assert.ok(warned.some((line) => /refused to start quickpress-rea plan/.test(line)), warned.join("\n"));
});

test("a quickpress-rea scout's Test (QA) seat starts on Composer 2.5", async () => {
  const ctx = reaSlice("kind: scout", "test");
  withStory(ctx, "step: implement\nround: 1\nstatus: implementing", "build-done");
  const { paseo, created } = fakePaseo();
  const result = await runFactoryTick(ctx.root, paseo);
  assert.equal(created.length, 1, JSON.stringify(result));
  assert.equal(created[0].labels.seat, "qa");
  assert.deepEqual(created[0].config, COMPOSER);
});

test("a quickpress-rea scout's builder seat is refused, with no Grok or Claude fallback, when the mission file names Sonnet", async () => {
  const ctx = reaSlice("kind: scout", "build");
  writeFileSync(
    join(ctx.root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "pipeline.json"),
    JSON.stringify({ ...PIPELINE, steps: { ...PIPELINE.steps, implement: { provider: "claude/claude-sonnet-5-5" } } }),
  );
  withStory(ctx, "", "todo");
  const { paseo, created } = fakePaseo();
  const warn = console.warn;
  console.warn = () => {};
  let result: Awaited<ReturnType<typeof runFactoryTick>>;
  try {
    result = await runFactoryTick(ctx.root, paseo);
  } finally {
    console.warn = warn;
  }
  assert.equal(created.length, 0);
  assert.match((result as { why: string }).why, /model refused: .*claude-sonnet-5-5 is not allowed/);
});

// Kiro seats start with permission prompts auto-accepted; Cursor's come from its profiles.
const AUTO = { auto_accept: true };
// Den, 2026-12-16: QuickPress work runs on Kiro (Claude Opus thinks, Sonnet builds).
const KIRO_PIPELINE = {
  steps: {
    plan: { provider: "kiro/claude-opus-5.5" },
    review: { provider: "kiro/claude-opus-5.5" },
    implement: { provider: "kiro/claude-sonnet-5.5" },
  },
  seats: {},
};

test("a Kiro pipeline: Opus for thinking steps and the reviewer seat, Sonnet for build steps and other seats, auto-accepted prompts, no Cursor settings", () => {
  const root = factoryRoot(KIRO_PIPELINE);
  const step = (name: "plan" | "diagnose" | "review" | "implement" | "fix") => missionStepModel(root, QUICKPRESS_REA_MISSION, name, PROFILES);
  assert.deepEqual(step("plan"), { config: { provider: "kiro/claude-opus-5.5", featureValues: AUTO } });
  assert.deepEqual(step("diagnose"), { config: { provider: "kiro/claude-opus-5.5", featureValues: AUTO } });
  assert.deepEqual(step("review"), { config: { provider: "kiro/claude-opus-5.5", featureValues: AUTO } });
  assert.deepEqual(step("implement"), { config: { provider: "kiro/claude-sonnet-5.5", featureValues: AUTO } });
  assert.deepEqual(step("fix"), { config: { provider: "kiro/claude-sonnet-5.5", featureValues: AUTO } });
  assert.deepEqual(missionSeatModel(root, QUICKPRESS_REA_MISSION, "reviewer", PROFILES), { config: { provider: "kiro/claude-opus-5.5", featureValues: AUTO } });
  assert.deepEqual(missionSeatModel(root, QUICKPRESS_REA_MISSION, "qa", PROFILES), { config: { provider: "kiro/claude-sonnet-5.5", featureValues: AUTO } });
});

test("the guard allows Kiro's Opus and Sonnet without Cursor's thinking rules, and still refuses other Kiro models", () => {
  assert.equal(missionModelRefusal({ provider: "kiro/claude-opus-5.5" }), null);
  assert.equal(missionModelRefusal({ provider: "kiro/claude-sonnet-5.5", modeId: "kiro_default" }), null);
  assert.match(missionModelRefusal({ provider: "kiro/auto" }) ?? "", /kiro\/auto is not allowed/);
  assert.match(missionModelRefusal({ provider: "cursor/composer-2.5", thinkingOptionId: "high" }) ?? "", /not medium/);
});

test("the mission manager: its manager seat, else Plan's model; null for other missions", () => {
  assert.deepEqual(missionManagerModels(factoryRoot(KIRO_PIPELINE), QUICKPRESS_REA_MISSION), [{ provider: "kiro/claude-opus-5.5" }]);
  const withSeat = { ...KIRO_PIPELINE, seats: { manager: { provider: "kiro/claude-opus-5.5", modeId: "kiro_default" } } };
  assert.deepEqual(missionManagerModels(factoryRoot(withSeat), QUICKPRESS_REA_MISSION), [{ provider: "kiro/claude-opus-5.5", modeId: "kiro_default" }]);
  assert.equal(missionManagerModels(factoryRoot(KIRO_PIPELINE, "other"), "other"), null);
  assert.equal(missionManagerModels(factoryRoot(null), QUICKPRESS_REA_MISSION), null);
});

const AGY_PIPELINE = {
  steps: {
    plan: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
    diagnose: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
    review: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
    implement: { provider: "antigravity/gemini-helium" },
    fix: { provider: "antigravity/gemini-helium" },
  },
  seats: {
    manager: { provider: "antigravity/gemini-pro-orchestrator-neon" },
    reviewer: { provider: "antigravity/gemini-4-neon", thinkingOptionId: "medium" },
  },
};

test("an Antigravity pipeline resolves thinking steps to Neon and build steps to Helium in full-access with no auto_accept or fast", () => {
  const root = factoryRoot(AGY_PIPELINE);
  const agyNeon = { provider: "antigravity/gemini-4-neon", modeId: "full-access", thinkingOptionId: "medium" };
  const agyHelium = { provider: "antigravity/gemini-helium", modeId: "full-access" };
  for (const step of ["plan", "diagnose", "review"] as const) {
    assert.deepEqual(missionStepModel(root, QUICKPRESS_REA_MISSION, step, PROFILES), { config: agyNeon }, step);
  }
  for (const step of ["implement", "fix"] as const) {
    assert.deepEqual(missionStepModel(root, QUICKPRESS_REA_MISSION, step, PROFILES), { config: agyHelium }, step);
  }
  assert.deepEqual(missionSeatModel(root, QUICKPRESS_REA_MISSION, "reviewer", PROFILES), { config: agyNeon });
  for (const role of ["qa", "builder", "design"]) {
    assert.deepEqual(missionSeatModel(root, QUICKPRESS_REA_MISSION, role, PROFILES), { config: agyHelium }, role);
  }
  assert.equal(configOf(missionStepModel(root, QUICKPRESS_REA_MISSION, "implement", PROFILES)).featureValues, undefined);
});

test("the guard allows equivalent Antigravity models without injecting thinking, and refuses unlisted Antigravity models", () => {
  const root = factoryRoot({
    ...AGY_PIPELINE,
    steps: { ...AGY_PIPELINE.steps, implement: { provider: "antigravity/gemini-pro-orchestrator-neon" } },
  });
  assert.deepEqual(missionStepModel(root, QUICKPRESS_REA_MISSION, "implement", PROFILES), {
    config: { provider: "antigravity/gemini-pro-orchestrator-neon", modeId: "full-access" },
  });
  for (const provider of [
    "antigravity/gemini-4-neon",
    "antigravity/gemini-4-carbon",
    "antigravity/gemini-helium",
    "antigravity/gemini-pro-orchestrator-neon",
    "antigravity/claude-opus-5-5",
    "antigravity/claude-sonnet-5-5",
  ]) {
    assert.equal(missionModelRefusal({ provider, modeId: "full-access" }), null, provider);
  }
  assert.match(missionModelRefusal({ provider: "antigravity/gemini-4-hydrogen", modeId: "full-access" }) ?? "", /gemini-4-hydrogen is not allowed/);
  assert.deepEqual(missionManagerModels(factoryRoot(AGY_PIPELINE), QUICKPRESS_REA_MISSION), [
    { provider: "antigravity/gemini-pro-orchestrator-neon", modeId: "full-access" },
  ]);
  const planOnly = { steps: { plan: { provider: "antigravity/gemini-4-neon" } }, seats: {} };
  assert.deepEqual(missionManagerModels(factoryRoot(planOnly), QUICKPRESS_REA_MISSION), [
    { provider: "antigravity/gemini-4-neon", modeId: "full-access" },
  ]);
});

test("a quickpress-rea tick with an Antigravity pipeline starts Plan on Neon and scout builder on Helium in full-access", async () => {
  const ship = reaSlice("kind: ship", "build");
  put(join(ship.root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "pipeline.json"), JSON.stringify(AGY_PIPELINE));
  withStory(ship, "", "todo");
  const shipPaseo = fakePaseo();
  assert.deepEqual(await runFactoryTick(ship.root, shipPaseo.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(shipPaseo.created[0].labels["loop-step"], "plan");
  assert.deepEqual(shipPaseo.created[0].config, { provider: "antigravity/gemini-4-neon", modeId: "full-access", thinkingOptionId: "medium" });

  const scout = reaSlice("kind: scout", "build");
  put(join(scout.root, ".harness", "factory", "missions", QUICKPRESS_REA_MISSION, "pipeline.json"), JSON.stringify(AGY_PIPELINE));
  withStory(scout, "", "todo");
  const scoutPaseo = fakePaseo();
  assert.deepEqual(await runFactoryTick(scout.root, scoutPaseo.paseo), { kind: "restarted", slice: "s1", agent: "new-1" });
  assert.equal(scoutPaseo.created[0].labels.seat, "builder");
  assert.deepEqual(scoutPaseo.created[0].config, { provider: "antigravity/gemini-helium", modeId: "full-access" });
});
