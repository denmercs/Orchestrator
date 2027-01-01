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
import { frontmatter, initiativesDir, writeFrontmatter } from "./harness-layout";
import { loadExplicitPhaseConfig, loadPhaseConfig, loadStepConfig } from "./agent-runner";
import { memoryArm } from "./holdout";
import { routeTrialFor, type RouteDir } from "./model-routing";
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
    create: async (spec) => {
      prompts.push(spec.prompt);
      return { id: "agent-9" };
    },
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

// A loop repo (a folder with a package.json) whose tuning file holds `settings`, or the raw text when a string.
function tunedRepo(settings?: Record<string, { value: unknown }> | string) {
  const repo = mkdtempSync(join(tmpdir(), "story-steps-repo-"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo-product" }), "utf8");
  if (settings !== undefined) {
    mkdirSync(join(repo, ".harness", "memory"), { recursive: true });
    writeFileSync(join(repo, ".harness", "memory", "tuning.json"), typeof settings === "string" ? settings : JSON.stringify({ settings }), "utf8");
  }
  return repo;
}

// Starts one step of a fresh story on `repo` and returns what the agent was given and the story's skill warnings.
async function launchOn(repo: string, step: "plan" | "implement" | "review", extra: Partial<Parameters<typeof launchStep>[0]> = {}, loopLabels: Record<string, string> = {}, arm?: string) {
  const { worktree, storyFile, ctx } = bare();
  if (arm) writeFrontmatter(storyFile, { memory_arm: arm });
  const created: Spec[] = [];
  await launchStep({
    api: stepProfiles,
    storyFile,
    worktree,
    ctx,
    step,
    round: 1,
    labels: { kind: "loop", "loop-step": step, "loop-repo": repo, ...loopLabels },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    create: async (spec) => {
      created.push(spec);
      return { id: "a-tuned" };
    },
    ...extra,
  });
  return { spec: created[0], warnings: frontmatter(readFileSync(storyFile, "utf8")).skill_warnings };
}

test("launchStep with no tuning file starts exactly as a repo with no memory folder", async () => {
  // Arrange: one repo with no .harness/memory, one with a memory folder that has no tuning file.
  const plain = tunedRepo();
  const withMemory = tunedRepo();
  mkdirSync(join(withMemory, ".harness", "memory"), { recursive: true });
  // Act
  const a = await launchOn(plain, "implement");
  const b = await launchOn(withMemory, "implement");
  // Assert: agent config, prompt and warnings match.
  assert.deepEqual(b.spec.config, a.spec.config);
  assert.equal(b.warnings, a.warnings);
  const sameDir = (prompt: string) => prompt.replace(/story-steps-\w+/g, "story-steps-X");
  assert.equal(sameDir(b.spec.prompt), sameDir(a.spec.prompt));
  assert.doesNotMatch(String(b.warnings), /tuning/);
});

test("launchStep reports an invalid tuning file in skill_warnings and still starts on today's config", async () => {
  // Arrange
  const clean = await launchOn(tunedRepo(), "implement");
  // Act: not JSON at all.
  const broken = await launchOn(tunedRepo("{ nope"), "implement");
  // Assert: the warning names the tuning file, and the config is unchanged.
  assert.match(String(broken.warnings), /tuning file .*tuning\.json is not valid JSON/);
  assert.deepEqual(broken.spec.config, clean.spec.config);
});

test("launchStep starts Implement on the host profile named by profile.implement, and only Implement", async () => {
  // Arrange
  const repo = tunedRepo({ "profile.implement": { value: "p_comp" } });
  const untuned = await launchOn(tunedRepo(), "implement");
  // Act
  const implement = await launchOn(repo, "implement");
  const review = await launchOn(repo, "review");
  const reviewUntuned = await launchOn(tunedRepo(), "review");
  // Assert: Implement is on Composer, it differs from today's, and Review keeps its own config.
  assert.deepEqual(implement.spec.config, { provider: "cursor/composer-2.5" });
  assert.notDeepEqual(untuned.spec.config, implement.spec.config);
  assert.deepEqual(review.spec.config, reviewUntuned.spec.config);
});

test("a holdout story starts on today's config and is labelled loop-arm: holdout, while a memory story is tuned", async () => {
  // Arrange: the repo tunes a profile, an implement-cycle cap and nothing else; holdout is the control group.
  const repo = tunedRepo({ "profile.implement": { value: "p_comp" }, implementCycles: { value: 2 } });
  const untuned = await launchOn(tunedRepo(), "implement");
  // Act
  const holdout = await launchOn(repo, "implement", {}, {}, "holdout");
  const holdoutPlan = await launchOn(repo, "plan", {}, {}, "holdout");
  const memory = await launchOn(repo, "implement", {}, {}, "memory");
  // Assert: holdout gets no tuned profile or cycle cap and the label; the memory arm still tunes and gets no label.
  assert.deepEqual(holdout.spec.config, untuned.spec.config);
  assert.equal(holdout.spec.labels["loop-arm"], "holdout");
  assert.doesNotMatch(holdoutPlan.spec.prompt, /Implement cycles\./);
  assert.deepEqual(memory.spec.config, { provider: "cursor/composer-2.5" });
  assert.equal(memory.spec.labels["loop-arm"], undefined);
});

test("launchStep tells Plan to plan at most implementCycles Implement cycles, and no other step", async () => {
  // Arrange
  const repo = tunedRepo({ implementCycles: { value: 3 } });
  const untuned = await launchOn(tunedRepo(), "plan");
  const sameDir = (prompt: string) => prompt.replace(/story-steps-\w+/g, "story-steps-X");
  // Act
  const plan = await launchOn(repo, "plan");
  const implement = await launchOn(repo, "implement");
  const implementUntuned = await launchOn(tunedRepo(), "implement");
  const review = await launchOn(repo, "review");
  const reviewUntuned = await launchOn(tunedRepo(), "review");
  // Assert: Plan gets the cap line, a repo with no value gets today's prompt, and other steps' prompts are unchanged.
  assert.match(plan.spec.prompt, /Plan at most 3 Implement cycles\./);
  assert.doesNotMatch(untuned.spec.prompt, /Implement cycles\./);
  assert.equal(sameDir(plan.spec.prompt), `${sameDir(untuned.spec.prompt)}\n\nPlan at most 3 Implement cycles.`);
  assert.equal(sameDir(implement.spec.prompt), sameDir(implementUntuned.spec.prompt));
  assert.equal(sameDir(review.spec.prompt), sameDir(reviewUntuned.spec.prompt));
});

test("launchStep warns about a profile.implement the host doesn't have and keeps today's config", async () => {
  // Arrange
  const untuned = await launchOn(tunedRepo(), "implement");
  // Act
  const tuned = await launchOn(tunedRepo({ "profile.implement": { value: "p_gone" } }), "implement");
  // Assert
  assert.deepEqual(tuned.spec.config, untuned.spec.config);
  assert.match(String(tuned.warnings), /profile\.implement.*p_gone/);
});

test("launchStep keeps the second Review's profile and the Claude-only models over a tuned profile", async () => {
  // Arrange: a tuned profile for Review and Implement, a second Review on Grok, and a claude-only initiative.
  const repo = tunedRepo({ "profile.review": { value: "p_comp" }, "profile.implement": { value: "p_comp" } });
  mkdirSync(join(initiativesDir(repo), "demo"), { recursive: true });
  writeFileSync(join(initiativesDir(repo), "demo", "initiative.md"), "---\nmodels: claude\n---\n", "utf8");
  // Act
  const second = await launchOn(repo, "review", { second: { profile: "p_grok", paths: ["a.ts"] } });
  const claudeOnly = await launchOn(repo, "implement", {}, { "loop-initiative": "demo" });
  // Assert: neither is overridden by the tuned profile.
  assert.deepEqual(second.spec.config, { provider: "cursor/grok-4.7" });
  assert.deepEqual(claudeOnly.spec.config, { provider: "claude/claude-sonnet-5-5", modeId: "auto" });
});

// A memory area note owning `globs`, written into the loop repo's memory folder.
function addArea(repo: string, slug: string, globs: string[]) {
  mkdirSync(join(repo, ".harness", "memory", "areas"), { recursive: true });
  const note = `---\ntype: area\nsteps: []\narea:\nfiles: []\ncitations: []\nverified_at:\nlast_used:\nstatus: seeded\nlearned_in: []\nsupports: []\nsupersedes: []\nsuperseded_by: []\nglobs:\n${globs.map((g) => `  - ${g}`).join("\n")}\n---\n\nThe ${slug} area.\n`;
  writeFileSync(join(repo, ".harness", "memory", "areas", `${slug}.md`), note, "utf8");
}

// Round 1 of Review on a branch that changed `paths` since `base`; true when it got the light prompt.
async function reviewsLight(repo: string, paths: string[], extra: Partial<Parameters<typeof launchStep>[0]> = {}) {
  const { worktree, ctx } = bare();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, stdio: "pipe" });
  git("init", "-q", "-b", "base");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "feature/s1");
  for (const path of paths) {
    mkdirSync(join(worktree, path, ".."), { recursive: true });
    writeFileSync(join(worktree, path), "x\n", "utf8");
  }
  git("add", "-A", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "change");
  const { spec } = await launchOn(repo, "review", { worktree, ctx: { ...ctx, base: "base" }, ...extra });
  return /Do not run the full test suite, full lint or build/.test(spec.prompt);
}

test("launchStep picks the Review mode from the areas the change touches and their tuned reviewMode", async () => {
  // Arrange: two areas; the repo's own pipeline says nothing, so today's mode is full.
  const setup = (settings?: Record<string, { value: unknown }>) => {
    const repo = tunedRepo(settings);
    addArea(repo, "docs", ["docs/**"]);
    addArea(repo, "api", ["server/**"]);
    return repo;
  };
  const bothLight = { "reviewMode.docs": { value: "light" }, "reviewMode.api": { value: "light" } };
  // Act + Assert: no tuning, or no tuned area touched, keeps today's full review.
  assert.equal(await reviewsLight(setup(), ["docs/a.md"]), false);
  assert.equal(await reviewsLight(setup({ "reviewMode.api": { value: "light" } }), ["docs/a.md"]), false);
  // Every touched area tuned light: light.
  assert.equal(await reviewsLight(setup(bothLight), ["docs/a.md"]), true);
  assert.equal(await reviewsLight(setup(bothLight), ["docs/a.md", "server/b.ts"]), true);
  // One touched area tuned full beats the light ones; one touched area with no tuning keeps today's mode.
  assert.equal(await reviewsLight(setup({ ...bothLight, "reviewMode.api": { value: "full" } }), ["docs/a.md", "server/b.ts"]), false);
  assert.equal(await reviewsLight(setup({ "reviewMode.docs": { value: "light" } }), ["docs/a.md", "server/b.ts"]), false);
  // An explicit reviewMode on the launch still wins over the tuning.
  assert.equal(await reviewsLight(setup(bothLight), ["docs/a.md"], { reviewMode: "full" }), false);
  assert.equal(await reviewsLight(setup({ "reviewMode.docs": { value: "full" } }), ["docs/a.md"], { reviewMode: "light" }), true);
});

// Model routing: a ladder of three Cursor rungs, cheapest first, and a story whose bucket trials `step` in `dir`.
const LADDER = ["p_comp", "p_grok", "p_c_opus"];
const ROUTE_DEFAULT = { provider: "cursor/grok-4.7" };
const storyIdFor = (step: string, dir: RouteDir, other = false) => {
  for (let n = 1; ; n++) {
    const trial = routeTrialFor(`demo/S${n}`);
    if (memoryArm(`demo/S${n}`) === "holdout") continue;
    if (other ? trial?.step !== step : trial?.step === step && trial.dir === dir) return `S${n}`;
  }
};

async function launchRouted(step: "implement" | "review", id: string, extra: Partial<Parameters<typeof launchStep>[0]> = {}, opts: { head?: string; base?: string; labels?: Record<string, string>; repo?: string; before?: (made: ReturnType<typeof bare>) => void } = {}) {
  const made = bare();
  opts.before?.(made);
  if (opts.head) writeFileSync(made.storyFile, readFileSync(made.storyFile, "utf8").replace("status: ready\n", `status: ready\n${opts.head}\n`), "utf8");
  const created: Spec[] = [];
  await launchStep({
    api: stepProfiles,
    storyFile: made.storyFile,
    worktree: made.worktree,
    ctx: { ...made.ctx, id, ...(opts.base ? { base: opts.base } : {}) },
    step,
    round: 1,
    labels: { kind: "loop", "loop-step": step, "loop-repo": opts.repo ?? tunedRepo(), "loop-initiative": "demo", ...opts.labels },
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readAgentConfig: async () => ROUTE_DEFAULT,
    create: async (spec) => {
      created.push(spec);
      return { id: "a-route" };
    },
    routeLadder: LADDER,
    ...extra,
  });
  return { spec: created[0], head: frontmatter(readFileSync(made.storyFile, "utf8")), ...made };
}

test("launchStep starts a trial story on the neighbouring rung, writes route_trial once and keeps it", async () => {
  // Arrange: a story trialling Implement cheaper, and one trialling it stronger.
  const cheaper = await launchRouted("implement", storyIdFor("implement", "cheaper"));
  const stronger = await launchRouted("implement", storyIdFor("implement", "stronger"));
  // Assert: each starts on its neighbour and records what it replaced.
  assert.deepEqual(cheaper.spec.config, { provider: "cursor/composer-2.5" });
  assert.deepEqual(JSON.parse(cheaper.head.route_trial), { step: "implement", dir: "cheaper", profile: "p_comp", from: "cursor/grok-4.7" });
  assert.deepEqual(stronger.spec.config, { provider: "cursor/claude-opus-5-5" });
  // Act: a later round of the same story, the record already on the file and a different default.
  const again = await launchRouted("implement", storyIdFor("implement", "cheaper"), { round: 2 }, { head: `route_trial: ${cheaper.head.route_trial}` });
  // Assert: it stays on the recorded neighbour and doesn't rewrite the record.
  assert.deepEqual(again.spec.config, { provider: "cursor/composer-2.5" });
  assert.equal(again.head.route_trial, cheaper.head.route_trial);
});

test("launchStep starts the default, writing no route_trial, with no ladder, for another step's bucket, or when the story is a holdout", async () => {
  const id = storyIdFor("implement", "cheaper");
  // Act
  const noLadder = await launchRouted("implement", id, { routeLadder: [] });
  const otherStep = await launchRouted("implement", storyIdFor("implement", "cheaper", true));
  const holdout = await launchRouted("implement", id, {}, { head: "memory_arm: holdout" });
  // Assert
  for (const run of [noLadder, otherStep, holdout]) {
    assert.deepEqual(run.spec.config, ROUTE_DEFAULT);
    assert.equal(run.head.route_trial, undefined);
  }
});

// Claude profiles on the host, so the built-in default ladder (haiku, sonnet, opus) has rungs to match.
const claudeProfiles = {
  config: {
    get: async () => ({
      daemon: {
        agentProfiles: [
          { id: "p_haiku", name: "Haiku", provider: "claude", model: "claude-haiku-5-5" },
          { id: "p_sonnet", name: "Sonnet", provider: "claude", model: "claude-sonnet-5-5" },
          { id: "p_opus", name: "Opus", provider: "claude", model: "claude-opus-5-5" },
        ],
      },
    }),
  },
};
const onClaude = { api: claudeProfiles, readAgentConfig: async () => ({ provider: "claude/claude-sonnet-5-5" }) };

test("launchStep trials on the default ladder when routeLadder is unset, and makes no trial when it is an explicit []", async () => {
  const id = storyIdFor("implement", "cheaper");
  // Act: unset (the default config), then explicitly off.
  const unset = await launchRouted("implement", id, { ...onClaude, routeLadder: undefined });
  const off = await launchRouted("implement", id, { ...onClaude, routeLadder: [] });
  // Assert: unset runs on the default ladder's cheaper neighbour and records it; [] keeps the default and writes nothing.
  assert.deepEqual(unset.spec.config, { provider: "claude/claude-haiku-5-5" });
  assert.deepEqual(JSON.parse(unset.head.route_trial), { step: "implement", dir: "cheaper", profile: "p_haiku", from: "claude/claude-sonnet-5-5" });
  assert.deepEqual(off.spec.config, { provider: "claude/claude-sonnet-5-5" });
  assert.equal(off.head.route_trial, undefined);
});

test("launchStep leaves memory_arm unwritten on a story that never loaded memory", async () => {
  // Arrange + Act: a routed launch of a story with no memory_arm, on a bucket that trials this step.
  const run = await launchRouted("implement", storyIdFor("implement", "cheaper"));
  // Assert: the trial happened, yet routing stamped no memory arm (it would skew the memory-vs-holdout comparison).
  assert.ok(run.head.route_trial);
  assert.equal(run.head.memory_arm, undefined);
});

test("launchStep trials within Claude for the Claude-only rule, and keeps the default for a holdout, an explicit phase profile and the second Review", async () => {
  // Arrange: a Claude-only initiative on a host with Claude profiles, and a cheaper Implement bucket.
  const repo = tunedRepo();
  mkdirSync(join(initiativesDir(repo), "demo"), { recursive: true });
  writeFileSync(join(initiativesDir(repo), "demo", "initiative.md"), "---\nmodels: claude\n---\n", "utf8");
  const phases = DEFAULT_PHASES.map((phase) => (phase.id === "implement" || phase.id === "review" ? { ...phase, profile: "p_grok" } : phase));
  const id = storyIdFor("implement", "cheaper");
  const claude = { ...onClaude, routeLadder: undefined };
  // Act
  const trial = await launchRouted("implement", id, claude, { repo });
  const holdout = await launchRouted("implement", id, claude, { repo, head: "memory_arm: holdout" });
  const explicit = await launchRouted("implement", id, { readPipeline: async () => ({ phases, sources: [] }) });
  const second = await launchRouted("review", storyIdFor("review", "cheaper"), { second: { profile: "p_c_opus", paths: ["a.ts"] } });
  // Assert: the trial steps down to Haiku and is recorded; the holdout stays on Claude's own pick; the others make no trial.
  assert.deepEqual(trial.spec.config, { provider: "claude/claude-haiku-5-5" });
  assert.deepEqual(JSON.parse(trial.head.route_trial), { step: "implement", dir: "cheaper", profile: "p_haiku", from: "claude/claude-sonnet-5-5" });
  assert.deepEqual(holdout.spec.config, { provider: "claude/claude-sonnet-5-5", modeId: "auto" });
  assert.deepEqual(explicit.spec.config, { provider: "cursor/grok-4.7" });
  assert.deepEqual(second.spec.config, { provider: "cursor/claude-opus-5-5" });
  for (const run of [holdout, explicit, second]) assert.equal(run.head.route_trial, undefined);
});

test("launchStep with routeOverPhase treats an explicit phase profile as the default rung, and without it makes no trial", async () => {
  // Arrange: the pipeline pins Implement to p_grok; a story whose bucket trials Implement cheaper.
  const phases = DEFAULT_PHASES.map((phase) => (phase.id === "implement" ? { ...phase, profile: "p_grok" } : phase));
  const pinned = { readPipeline: async () => ({ phases, sources: [] }) };
  const id = storyIdFor("implement", "cheaper");
  // Act
  const over = await launchRouted("implement", id, { ...pinned, routeOverPhase: true });
  const without = await launchRouted("implement", id, pinned);
  const holdout = await launchRouted("implement", id, { ...pinned, routeOverPhase: true }, { head: "memory_arm: holdout" });
  // Assert: with the flag the phase profile is the starting rung and the neighbour runs, recorded once; without it, or for a holdout, the pin holds.
  assert.deepEqual(over.spec.config, { provider: "cursor/composer-2.5" });
  assert.deepEqual(JSON.parse(over.head.route_trial), { step: "implement", dir: "cheaper", profile: "p_comp", from: "cursor/grok-4.7" });
  for (const run of [without, holdout]) {
    assert.deepEqual(run.spec.config, { provider: "cursor/grok-4.7" });
    assert.equal(run.head.route_trial, undefined);
  }
});

test("launchStep keeps Claude's pick when a Claude-only story's recorded trial names a non-Claude profile", async () => {
  // Arrange: a Claude-only initiative, and a story that already trialled on a cursor profile (recorded before `models: claude` was set).
  const repo = tunedRepo();
  mkdirSync(join(initiativesDir(repo), "demo"), { recursive: true });
  writeFileSync(join(initiativesDir(repo), "demo", "initiative.md"), "---\nmodels: claude\n---\n", "utf8");
  const record = JSON.stringify({ step: "implement", dir: "cheaper", profile: "p_comp", from: "cursor/grok-4.7" });
  // Act
  const run = await launchRouted("implement", storyIdFor("implement", "cheaper"), {}, { repo, head: `route_trial: ${record}` });
  // Assert: the cursor trial is dropped, the step stays on Claude.
  assert.match((run.spec.config as { provider: string }).provider, /^claude\//);
});

test("launchStep reads host profiles only for a routing step", async () => {
  // Arrange: an api that counts config reads, and an unset ladder.
  let reads = 0;
  const get = async () => {
    reads++;
    return claudeProfiles.config.get();
  };
  const api = { config: { get } };
  const id = storyIdFor("implement", "cheaper");
  // Act: a verify step (never routed), then an Implement step; the tuned repo's own reads count on both.
  await launchRouted("verify" as "implement", id, { api, readAgentConfig: onClaude.readAgentConfig, routeLadder: undefined });
  const afterVerify = reads;
  await launchRouted("implement", id, { api, readAgentConfig: onClaude.readAgentConfig, routeLadder: undefined });
  // Assert
  assert.equal(reads - afterVerify - afterVerify, 1, "implement reads the profiles once more than verify, for routing");
});

test("launchStep doesn't trial Review on a neighbour of the second Review's model family", async () => {
  // Arrange: the repo's second Review runs on Composer, so a cheaper Review neighbour (Composer) clashes.
  const before = ({ worktree }: ReturnType<typeof bare>) => {
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["src/**"], profile: "p_comp" } }), "utf8");
  };
  // Act
  const clash = await launchRouted("review", storyIdFor("review", "cheaper"), {}, { before });
  const clear = await launchRouted("review", storyIdFor("review", "stronger"), {}, { before });
  // Assert: the clash keeps the default and writes nothing; the other direction still trials.
  assert.deepEqual(clash.spec.config, ROUTE_DEFAULT);
  assert.equal(clash.head.route_trial, undefined);
  assert.deepEqual(clear.spec.config, { provider: "cursor/claude-opus-5-5" });
});

test("launchStep applies profileHighRisk.implement only when the branch touches the secondReview paths", async () => {
  // Arrange: a git branch whose commit touches `src/a.ts`, or `docs/a.md`.
  const branch = (file: string) => ({ worktree }: ReturnType<typeof bare>) => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, stdio: "ignore" });
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["src/**"], profile: "p_c_opus" } }), "utf8");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    mkdirSync(join(worktree, file, ".."), { recursive: true });
    writeFileSync(join(worktree, file), "x", "utf8");
    git("add", "-A");
    git("commit", "-q", "-m", "work");
  };
  const repo = tunedRepo({ "profileHighRisk.implement": { value: "p_c_opus" } });
  const run = (file: string, step: "implement" | "review" = "implement") => launchRouted(step, "S0", { routeLadder: [] }, { repo, base: "main", before: branch(file) });
  // Act
  const risky = await run("src/a.ts");
  const safe = await run("docs/a.md");
  const review = await run("src/a.ts", "review");
  // Assert: only the risky Implement moves to the stronger profile.
  assert.deepEqual(risky.spec.config, { provider: "cursor/claude-opus-5-5" });
  assert.deepEqual(safe.spec.config, ROUTE_DEFAULT);
  assert.deepEqual(review.spec.config, ROUTE_DEFAULT);
});

test("launchStep applies profileHighRisk.implement to a round-1 Implement whose Plan names secondReview paths", async () => {
  // Arrange: a branch with no commits of its own, so there is no diff yet, and a Plan that lists `src/a.ts` or `docs/a.md`.
  const planned = (file: string) => ({ worktree }: ReturnType<typeof bare>) => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, stdio: "ignore" });
    mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
    writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["src/**"], profile: "p_c_opus" } }), "utf8");
    writeFileSync(join(worktree, ".harness", "state.md"), `## Plan\n\n**Files:**\n- \`${file}\`\n\n## Status\nimplement-running\n`, "utf8");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
  };
  const repo = tunedRepo({ "profileHighRisk.implement": { value: "p_c_opus" } });
  const run = (file: string) => launchRouted("implement", "S0", { routeLadder: [] }, { repo, base: "main", before: planned(file) });
  // Act
  const risky = await run("src/a.ts");
  const safe = await run("docs/a.md");
  // Assert: the planned risky path moves Implement to the stronger profile before any code is written.
  assert.deepEqual(risky.spec.config, { provider: "cursor/claude-opus-5-5" });
  assert.deepEqual(safe.spec.config, ROUTE_DEFAULT);
});
