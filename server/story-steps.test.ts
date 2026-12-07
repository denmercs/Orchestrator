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
import { loadPhaseConfig, loadStepConfig } from "./agent-runner";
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
