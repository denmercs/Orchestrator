import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter } from "./harness-layout";

// Story shape in the loop: plan-done records the shape Plan chose, and each step loads its shape's skills.
// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-shape-home-"));
process.env.HOME = home;
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");
const registry = initiativeLoopsFile(home);

const state = (shapeLine: string) =>
  `# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange things.\n${shapeLine}\n**Files:**\n- \`server/a.ts\`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n`;

// A repo with one story in Plan whose frontmatter carries `extra` (e.g. `shape: perf`).
function planDone(planState: string, extra = "") {
  const root = mkdtempSync(join(tmpdir(), "loop-repo-"));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const stories = join(init, "phases", "1-meter", "stories");
  mkdirSync(stories, { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(init, "phases", "1-meter", "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(stories, "01-story.md");
  writeFileSync(
    story,
    `---\nid: S1\ntitle: Demo story\nstatus: planning\nstep: plan\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: a1\n${extra}---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), planState, "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "plan", "loop-round": "1" };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  const host = { ...fake.host, refreshSession: async (id: string) => { const f = await fake.host.refreshSession(id); return f ? { ...f, status: f.status ?? "idle" } : f; } };
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => null,
    { cap: () => 1000, rows: () => [] },
  );
  const end = () => loop.onTurnEnded(host, { agentId: "a1", outcome: { kind: "completed" } } as never);
  return { root, story, end, created: fake.created, meta: () => frontmatter(readFileSync(story, "utf8")) };
}

test("plan-done writes the shape and why Plan chose", async () => {
  const run = planDone(state("**Shape:** bugfix — fixes the stale cache"));

  await run.end();

  assert.equal(run.meta().shape, "bugfix");
  assert.equal(run.meta().shape_why, "fixes the stale cache");
});

test("plan-done keeps a shape the story already has", async () => {
  const run = planDone(state("**Shape:** bugfix — fixes the stale cache"), "shape: perf\n");

  await run.end();

  assert.equal(run.meta().shape, "perf");
  assert.equal(run.meta().shape_why, undefined);
});

test("a bugfix story's Implement prompt names the bugfix skill", async () => {
  const run = planDone(state(""), "shape: bugfix\n");

  await run.end();

  const prompt = run.created.at(-1)?.prompt ?? "";
  assert.match(prompt, /Also use these skills: .*\bbugfix\b/);
  assert.doesNotMatch(prompt, /Also use these skills: .*\btdd\b/);
});

test("a feature story's Implement prompt names tdd", async () => {
  const run = planDone(state(""));

  await run.end();

  assert.match(run.created.at(-1)?.prompt ?? "", /Also use these skills: .*\btdd\b/);
});

test("a resumed agent without step_skills gets its shape's skills too", async () => {
  const { resumeSkills } = await import("./initiative-loop/steps");
  const ctx = { readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }) } as never;

  const bugfix = await resumeSkills(ctx, "implement", { shape: "bugfix" } as never, 1);
  const feature = await resumeSkills(ctx, "fix", {} as never, 1);

  assert.ok(bugfix.some((skill) => skill.name === "bugfix"));
  assert.ok(feature.some((skill) => skill.name === "tdd"));
});
