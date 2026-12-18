import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { readMarker, type StoryContext } from "../shared/story-method";
import { frontmatter } from "./harness-layout";
import { loadExplicitPhaseConfig, loadPhaseConfig, loadStepConfig } from "./agent-runner";
import { launchStep } from "./story-steps";

type Spec = { title: string; config: unknown; prompt: string; labels: Record<string, string> };

// A story file and a worktree with nothing around them: no initiative, no phase, no workspace.
function bare() {
  const dir = mkdtempSync(join(tmpdir(), "story-steps-"));
  const worktree = join(dir, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const storyFile = join(dir, "S1.md");
  writeFileSync(storyFile, "---\nid: S1\ntitle: Demo story\nstatus: ready\n---\n\n## Goal\n\nShip it.\n", "utf8");
  const ctx: StoryContext = {
    id: "S1",
    title: "Demo story",
    body: "## Goal\n\nShip it.\n",
    ticketKey: null,
    ticketUrl: null,
    storyFile,
    storiesDir: dir,
    phaseLabel: "",
    phaseTitle: "",
    architectureFile: null,
    initiativeTitle: "",
    initiativeFile: join(dir, "initiative.md"),
    branch: "feature/s1",
    base: "origin/main",
  };
  return { worktree, storyFile, ctx };
}

const labels = { kind: "factory-seat", "loop-step": "implement", "loop-round": "2" };

test("launchStep marks the step running, starts the agent with its labels and prompt, and records it on the story", async () => {
  // Arrange: a story file and a worktree, and a create that records what it is given.
  const { worktree, storyFile, ctx } = bare();
  const created: Spec[] = [];
  // Act
  const id = await launchStep({
    api: { config: { get: async () => ({}) } },
    storyFile,
    worktree,
    ctx,
    step: "implement",
    round: 2,
    labels,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      created.push(spec);
      return { id: "agent-7" };
    },
  });
  // Assert: the marker, the story's step fields and the agent's labels and prompt.
  assert.equal(id, "agent-7");
  assert.equal(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker, "implement-running");
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.status, "implementing");
  assert.equal(meta.step, "implement");
  assert.equal(meta.round, "2");
  assert.equal(meta.agent, "agent-7");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].labels, labels);
  assert.match(created[0].title, /S1 · Implement r2 — Demo story/);
  assert.match(created[0].prompt, /Demo story/);
});

test("launchStep records when the step started, as the injected now, beside step and round", async () => {
  // Arrange: a fixed clock, so the Control Room can show how long a step has been running.
  const { worktree, storyFile, ctx } = bare();
  // Act
  await launchStep({
    api: { config: { get: async () => ({}) } },
    storyFile,
    worktree,
    ctx,
    step: "implement",
    round: 2,
    labels,
    now: () => new Date("2026-03-04T05:06:07.000Z"),
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async () => ({ id: "agent-7" }),
  });
  // Assert: the start time is written in ISO form next to the step and round it belongs to.
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.step, "implement");
  assert.equal(meta.round, "2");
  assert.equal(meta.step_started_at, "2026-03-04T05:06:07.000Z");
});

test("launchStep leaves the story untouched when the agent fails to start", async () => {
  // Arrange
  const { worktree, storyFile, ctx } = bare();
  // Act + assert: the error comes back, and no agent is recorded.
  await assert.rejects(
    launchStep({
      api: { config: { get: async () => ({}) } },
      storyFile,
      worktree,
      ctx,
      step: "plan",
      round: 1,
      labels,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
      create: async () => {
        throw new Error("no daemon");
      },
    }),
    /no daemon/,
  );
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.status, "ready");
  assert.equal(meta.agent, undefined);
});

test("loadPhaseConfig and loadStepConfig read profiles from a plain { config: { get } } object", async () => {
  // Arrange: no Paseo handle, only the one call the runner helpers make.
  const profiles = {
    config: { get: async () => ({ daemon: { agentProfiles: [{ id: "p1", name: "fast", provider: "claude", model: "haiku" }] } }) },
  };
  const fallback = { provider: "claude", modeId: "auto" };

  // Act and assert: a named profile is found, an unknown one falls back, and a step reads its default.
  assert.deepEqual(await loadExplicitPhaseConfig(profiles, "fast"), { provider: "claude/haiku" });
  assert.equal(await loadExplicitPhaseConfig(profiles, undefined), null);
  assert.equal(await loadExplicitPhaseConfig(profiles, "missing"), null);
  assert.deepEqual(await loadPhaseConfig(profiles, "fast", fallback), { provider: "claude/haiku" });
  assert.deepEqual(await loadPhaseConfig(profiles, "missing", fallback), fallback);
  const step = await loadStepConfig(profiles, DEFAULT_LOOP_CONFIG, "implement", "");
  assert.equal(typeof step.provider, "string");
});

test("a restart of a step that already wrote its done marker keeps the marker; a first launch still marks it running", async () => {
  for (const [attempt, expected] of [[2, "implement-done"], [undefined, "implement-running"]] as const) {
    const { worktree, storyFile, ctx } = bare();
    writeFileSync(join(worktree, ".harness", "state.md"), "# State\n\n## Status\n\nimplement-done\n", "utf8");
    await launchStep({
      api: { config: { get: async () => ({}) } },
      storyFile,
      worktree,
      ctx,
      step: "implement",
      round: 1,
      labels,
      attempt,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
      create: async () => ({ id: "agent-8" }),
    });
    assert.equal(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker, expected, String(attempt));
  }
});

test("launchStep copies the repo's kit rules into the worktree before the agent is created", async () => {
  // Arrange: a git worktree whose pipeline.json lists a rule, and a plugin folder holding the kit.
  const { worktree, storyFile, ctx } = bare();
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ rules: ["react-patterns"] }));
  const home = mkdtempSync(join(tmpdir(), "story-steps-home-"));
  const plugin = join(home, "plugin");
  mkdirSync(join(plugin, "skills"), { recursive: true });
  mkdirSync(join(plugin, "rules"), { recursive: true });
  writeFileSync(join(plugin, "rules", "react-patterns.mdc"), "---\nglobs: []\n---\n# React\n");
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: plugin } } }));
  const saved = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const seen: boolean[] = [];
  try {
    // Act
    await launchStep({
      api: { config: { get: async () => ({}) } },
      storyFile,
      worktree,
      ctx,
      step: "plan",
      round: 1,
      labels,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
      create: async () => {
        seen.push(existsSync(join(worktree, ".claude", "rules", "orchestrator", "react-patterns.md")));
        seen.push(existsSync(join(worktree, ".kiro", "steering", "orchestrator", "react-patterns.md")));
        return { id: "agent-8" };
      },
    });
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
  // Assert: both copies were on disk when the agent was created.
  assert.deepEqual(seen, [true, true]);
});

// Runs launchStep for a step on a worktree and returns the prompt the agent was created with.
async function promptFor(step: "implement" | "review", worktree: string, storyFile: string, ctx: StoryContext) {
  const prompts: string[] = [];
  await launchStep({
    api: { config: { get: async () => ({}) } },
    storyFile,
    worktree,
    ctx,
    step,
    round: 1,
    labels: { ...labels, "loop-step": step },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      prompts.push(spec.prompt);
      return { id: "agent-9" };
    },
  });
  return prompts[0];
}

// A committed git worktree with a start script and one changed file, so the story is (or is not) a UI story.
function committed(file: string) {
  const made = bare();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: made.worktree, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(made.worktree, "package.json"), JSON.stringify({ scripts: { start: "node ." } }));
  writeFileSync(join(made.worktree, ".gitignore"), ".harness/\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  writeFileSync(join(made.worktree, file), "x");
  return made;
}

test("launchStep for review on a UI story with no runtime evidence tells the reviewer to write a blocking line", async () => {
  // Arrange: a UI story (a changed .tsx file) and no .harness/evidence files.
  const { worktree, storyFile, ctx } = committed("App.tsx");
  // Act
  const prompt = await promptFor("review", worktree, storyFile, ctx);
  // Assert: the missing evidence is a blocking instruction.
  assert.match(prompt, /add one `blocking:` line naming this reason: runtime evidence is missing/);
});

test("launchStep for review on a story whose feature card has no row in the map tells the reviewer to write a blocking line", async () => {
  // Arrange: a story whose plan has a Feature card `x`, and a map with no row for it.
  const { worktree, storyFile, ctx } = committed("notes.md");
  writeFileSync(join(worktree, ".harness", "state.md"), "## Plan\nDo it.\n\n**Feature:** `x`\n\n## Cycles\n", "utf8");
  mkdirSync(join(worktree, "docs"), { recursive: true });
  writeFileSync(join(worktree, "docs", "feature-map.md"), "| ID | Behavior | Proof |\n|---|---|---|\n| y | Y works | server/y.test.ts |\n");
  // Act
  const prompt = await promptFor("review", worktree, storyFile, ctx);
  // Assert: the missing row is a blocking instruction naming the card.
  assert.match(prompt, /blocking:[^\n]*no row for `x`/);
});

test("launchStep for implement on a non-UI story has no run-the-app line, and a UI story has one", async () => {
  // Arrange: one worktree changes only a .md file, the other a .tsx file.
  const plain = committed("notes.md");
  const ui = committed("App.tsx");
  // The kit is read from the plugin folder Paseo names, so point it at this repo.
  const home = mkdtempSync(join(tmpdir(), "story-steps-home-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { orchestrator: { path: process.cwd() } } }));
  const saved = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  let plainPrompt: string;
  let uiPrompt: string;
  try {
    // Act
    plainPrompt = await promptFor("implement", plain.worktree, plain.storyFile, plain.ctx);
    uiPrompt = await promptFor("implement", ui.worktree, ui.storyFile, ui.ctx);
  } finally {
    if (saved === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
  // Assert: only the UI story is told to run the app.
  assert.doesNotMatch(plainPrompt, /run-the-app/);
  assert.match(uiPrompt, /run-the-app/);
});

test("launchStep passes advised to the implement prompt, which then starts with the read-the-advisor line", async () => {
  // Arrange
  const { worktree, storyFile, ctx } = committed("notes.md");
  const prompts: string[] = [];
  // Act
  await launchStep({
    api: { config: { get: async () => ({}) } },
    storyFile,
    worktree,
    ctx,
    step: "implement",
    round: 1,
    labels: { ...labels, "loop-step": "implement" },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => (prompts.push(spec.prompt), { id: "agent-9" }),
    advised: true,
  });
  const plain = await promptFor("implement", worktree, storyFile, ctx);
  // Assert
  assert.match(prompts[0].split("\n")[0], /Read `## Advisor` in `\.harness\/state\.md` first/);
  assert.doesNotMatch(plain, /## Advisor/);
});

const stepProfiles = {
  config: {
    get: async () => ({
      daemon: {
        agentProfiles: [
          { id: "p_agy", name: "Antigravity Neon", provider: "antigravity", model: "gemini-4-neon", modeId: "auto" },
          { id: "p_c_opus", name: "Opus", provider: "cursor", model: "claude-opus-5-5" },
          { id: "p_grok", name: "Grok", provider: "cursor", model: "grok-4.7" },
          { id: "p_comp", name: "Composer", provider: "cursor", model: "composer-2.5" },
        ],
      },
    }),
  },
};

test("launchStep respects explicit Antigravity phase profile over product and Orchestrator defaults", async () => {
  for (const pkgName of ["demo-product", "@denmercs/orchestrator"]) {
    const { worktree, storyFile, ctx } = bare();
    writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: pkgName }), "utf8");
    const created: Spec[] = [];
    const phases = DEFAULT_PHASES.map((phase) =>
      phase.id === "plan" || phase.id === "review" ? { ...phase, profile: "p_agy" } : phase,
    );
    await launchStep({
      api: stepProfiles,
      storyFile,
      worktree,
      ctx,
      step: "plan",
      round: 1,
      labels: { kind: "loop", "loop-step": "plan" },
      readPipeline: async () => ({ phases, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
      create: async (spec) => {
        created.push(spec);
        return { id: "a-plan" };
      },
    });
    assert.deepEqual(created[0].config, { provider: "antigravity/gemini-4-neon", modeId: "auto" });
  }
});

test("launchStep respects .orchestrator/pipeline.json profile and falls back to defaults when unset or unknown", async () => {
  // Repo pipeline explicit Antigravity profile wins on Orchestrator repo.
  const explicit = bare();
  writeFileSync(join(explicit.worktree, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }), "utf8");
  mkdirSync(join(explicit.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(
    join(explicit.worktree, ".orchestrator", "pipeline.json"),
    JSON.stringify({ phases: { implement: { profile: "Antigravity Neon" } } }),
    "utf8",
  );
  const explicitCreated: Spec[] = [];
  await launchStep({
    api: stepProfiles,
    storyFile: explicit.storyFile,
    worktree: explicit.worktree,
    ctx: explicit.ctx,
    step: "implement",
    round: 1,
    labels: { kind: "loop", "loop-step": "implement" },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      explicitCreated.push(spec);
      return { id: "a-impl" };
    },
  });
  assert.deepEqual(explicitCreated[0].config, { provider: "antigravity/gemini-4-neon", modeId: "auto" });

  // Unset profile falls back to product Cursor Opus default for Plan.
  const productUnset = bare();
  writeFileSync(join(productUnset.worktree, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  const productCreated: Spec[] = [];
  await launchStep({
    api: stepProfiles,
    storyFile: productUnset.storyFile,
    worktree: productUnset.worktree,
    ctx: productUnset.ctx,
    step: "plan",
    round: 1,
    labels: { kind: "loop", "loop-step": "plan" },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      productCreated.push(spec);
      return { id: "a-prod" };
    },
  });
  assert.deepEqual(productCreated[0].config, { provider: "cursor/claude-opus-5-5" });

  // Unknown profile on Orchestrator falls back to orchestratorStepConfig (Claude Sonnet for implement).
  const orchMissing = bare();
  writeFileSync(join(orchMissing.worktree, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }), "utf8");
  const orchCreated: Spec[] = [];
  await launchStep({
    api: stepProfiles,
    storyFile: orchMissing.storyFile,
    worktree: orchMissing.worktree,
    ctx: orchMissing.ctx,
    step: "implement",
    round: 1,
    labels: { kind: "loop", "loop-step": "implement" },
    readPipeline: async () => ({
      phases: DEFAULT_PHASES.map((phase) => (phase.id === "implement" ? { ...phase, profile: "missing" } : phase)),
      sources: [],
    }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      orchCreated.push(spec);
      return { id: "a-orch" };
    },
  });
  assert.deepEqual(orchCreated[0].config, { provider: "claude/claude-sonnet-5-5", modeId: "auto" });
});
