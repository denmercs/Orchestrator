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
import { citationHash, type Note, writeNote } from "./memory";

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

function makeFixture(opts: { repoDir?: boolean; arm?: "memory" | "holdout"; related?: boolean } = {}) {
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
    `---\nid: S1\ntitle: Rework server-harness loader\nstatus: planning\n${opts.arm ? `memory_arm: ${opts.arm}\n` : ""}---\n\n${opts.related ? "Ship it in server/a.ts." : "Ship it."}\n`,
    "utf8",
  );
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1\n\n## Status\nstarting\n\n## Plan\n**Files:** `server/a.ts`\n",
    "utf8",
  );

  const mission = "m1";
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

  const created: { prompt: string; labels: Record<string, string>; title: string }[] = [];
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        created.push({ prompt: spec.prompt, labels: spec.labels, title: spec.title });
        return { id: `a-${created.length}` };
      },
      list: async () => ({ entries: [] }),
    },
    steps: {
      api: { config: { get: async () => ({ config: { daemon: { agentProfiles: [] } } }) } } as never,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
  };

  const ctx: StoryContext = {
    id: "S1",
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
  return { root, memoryRoot, worktree, storyFile, created, launch };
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
