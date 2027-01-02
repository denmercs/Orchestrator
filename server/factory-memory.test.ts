import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { parseSliceState, type FactorySlice } from "../shared/factory";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { MARKERS, type StoryContext } from "../shared/story-method";
import type { TelemetryRow } from "./context-telemetry";
import { sliceDir } from "./factory-layout";
import { MERGED_STORY_SNAPSHOT, onFactorySliceMerged, recordFactoryExpected } from "./factory-memory";
import { leaveBuild } from "./factory-phases";
import { leaveReview } from "./factory-ship";
import { launcher } from "./factory-seat-launch";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { citationHash, MEMORY_DIR, readMemory, type Note, writeNote } from "./memory";
import type { PrStatus } from "./pr-checks";
import { TUNER_FILE } from "./tuner";
import { readTuning, setTuning } from "./tuning";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE_BEFORE = "export const a = 1;\nexport const b = 2;";
const SOURCE_AFTER = "export const a = 10;\nexport const b = 2;";
const MERGED_AT = "2026-12-20T10:00:00.000Z";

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

function prMerged(over: Partial<PrStatus> = {}): PrStatus {
  return {
    number: 42,
    url: "https://example.test/pull/42",
    state: "merged",
    headSha: "abc123",
    mergedAt: MERGED_AT,
    mergeCommit: undefined,
    failing: [],
    conflicting: false,
    ...over,
  };
}

function initGitWorktree(worktree: string, fileText = SOURCE_AFTER) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@test", ...args], { cwd: worktree });
  mkdirSync(join(worktree, "server"), { recursive: true });
  writeFileSync(join(worktree, "server", "a.ts"), SOURCE_BEFORE, "utf8");
  git("init", "-q");
  git("add", "server/a.ts");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(worktree, "server", "a.ts"), fileText, "utf8");
  git("add", "server/a.ts");
  git("commit", "-q", "-m", "work");
}

function makeShipFixture(opts: {
  withMemory?: boolean;
  repoDir?: boolean;
  storyExtra?: string;
  stateExtra?: string;
  worktreeText?: string;
  phase?: string;
  ready?: string;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fmem-")));
  roots.push(root);
  const memoryRoot = opts.repoDir ? join(root, "repo") : root;
  if (opts.repoDir) mkdirSync(memoryRoot, { recursive: true });
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  initGitWorktree(worktree, opts.worktreeText ?? SOURCE_AFTER);

  const storyFile = join(worktree, ".harness", "story.md");
  writeFileSync(
    storyFile,
    `---\nid: S1\ntitle: Rework server-harness loader\nstatus: pr-open\nbase: origin/main\n${opts.storyExtra ?? ""}---\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    `# S1\n\n## Status\nreview-done\n\n## Plan\n**Files:**\n- \`server/a.ts\`\n- \`server/b.ts\`\n\n## Review findings\n${opts.stateExtra ?? ""}`,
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
  const statePath = join(dir, "state.md");
  writeFileSync(
    statePath,
    `---\nkind: ship\nphase: ${opts.phase ?? "ship"}\nrun: on\npr: 42\n${opts.ready === undefined ? "ready: ci\n" : opts.ready ? `ready: ${opts.ready}\n` : ""}worktree: ${worktree}\nstory: ${storyFile}\n---\n`,
    "utf8",
  );

  if (opts.withMemory) {
    writeNote(memoryRoot, note({ type: "area", slug: "server-harness", globs: ["server/**"], body: "\nServer area.\n" }));
    writeNote(
      memoryRoot,
      note({
        slug: "loader-fact",
        area: "server-harness",
        files: ["server/a.ts"],
        citations: [{ path: "server/a.ts", from: 1, to: 2, hash: citationHash(SOURCE_BEFORE.split("\n")) }],
        body: "\nThe loader reads a and b together.\n",
      }),
    );
  }

  const readSlice = (): FactorySlice => ({
    id: "s1",
    mission,
    state: parseSliceState(frontmatter(readFileSync(statePath, "utf8"))),
    spec: "Rework server-harness loader",
    design: "",
    proof: "",
  });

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

  return { root, memoryRoot, worktree, storyFile, statePath, dir, mission, readSlice, ctx };
}

function makePorts(over: Partial<TickPaseo> = {}): { ports: TickPaseo; created: { prompt: string; labels: Record<string, string> }[]; steers: string[] } {
  const created: { prompt: string; labels: Record<string, string> }[] = [];
  const steers: string[] = [];
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async (spec) => {
        created.push({ prompt: spec.prompt, labels: spec.labels });
        return { id: `a-${created.length}` };
      },
      list: async () => ({ entries: [] }),
    },
    steps: {
      api: { config: { get: async () => ({ config: { daemon: { agentProfiles: [] } } }) } } as never,
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    steer: async (line) => void steers.push(line),
    prStatus: async () => prMerged(),
    cost: { cap: async () => 5, rows: async () => [] },
    ...over,
  };
  return { ports, created, steers };
}

function seedMergedSlices(
  root: string,
  mission: string,
  count: number,
  opts: { costUsd: number; arm?: "memory" | "holdout"; variance?: Record<string, number> | null; memoryRoot?: string },
): TelemetryRow[] {
  const rows: TelemetryRow[] = [];
  for (let i = 1; i <= count; i++) {
    const id = `past-${String(i).padStart(2, "0")}`;
    const dir = sliceDir(root, mission, id);
    mkdirSync(dir, { recursive: true });
    const day = String(i).padStart(2, "0");
    const mergedAt = `2026-12-${day}T12:00:00.000Z`;
    writeFileSync(
      join(dir, "state.md"),
      `---\nkind: ship\nphase: ship\nrun: off\nmerged: ${mergedAt}\n${opts.memoryRoot ? `repo: ${opts.memoryRoot}\n` : ""}---\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, MERGED_STORY_SNAPSHOT),
      `---\nid: ${id}\nstatus: merged\nmerged_at: ${mergedAt}\nplanned_files: 2\n${opts.arm ? `memory_arm: ${opts.arm}\n` : ""}${opts.variance ? `variance: ${JSON.stringify(opts.variance)}\n` : ""}---\n\n## Outcome\n\n### Merged\n- 1 review round, 0 CI fix attempts\n`,
      "utf8",
    );
    rows.push({
      event: "turn",
      at: `2026-12-${day}T11:40:00.000Z`,
      agentId: `ag-${id}`,
      initiative: mission,
      story: id,
      step: "implement",
      turnCostUsd: opts.costUsd,
    } as TelemetryRow);
  }
  return rows;
}

test("Factory merge is a clean no-op for memory hooks when .harness/memory/ is absent", async () => {
  const fx = makeShipFixture({ withMemory: false });
  let refreshed = 0;
  let captured = 0;
  const { ports, steers } = makePorts({
    memory: {
      refresh: async () => void refreshed++,
      captureCorrections: () => void captured++,
    },
  });

  await runFactoryTick(fx.root, ports);

  assert.equal(frontmatter(readFileSync(fx.statePath, "utf8")).merged, MERGED_AT);
  assert.equal(frontmatter(readFileSync(fx.storyFile, "utf8")).status, "merged");
  assert.equal(steers.length, 1);
  assert.equal(refreshed, 0);
  assert.equal(captured, 0);
  assert.equal(existsSync(join(fx.memoryRoot, MEMORY_DIR)), false);
  assert.equal(existsSync(join(fx.dir, MERGED_STORY_SNAPSHOT)), false);
  assert.equal(frontmatter(readFileSync(fx.storyFile, "utf8")).variance, undefined);
});

test("Factory merge runs mergeUpkeep, refresh, distill, captureCorrections, and retires promoted correction", async () => {
  const fx = makeShipFixture({
    withMemory: true,
    repoDir: true,
    storyExtra: "memory_loaded: notes/loader-fact\ndiscovered_from: corrections/testing/keep-tests-fast\n",
  });
  writeNote(
    fx.memoryRoot,
    note({
      type: "correction",
      category: "testing",
      slug: "keep-tests-fast",
      area: "server-harness",
      status: "active",
      count: 5,
      body: "\nKeep tests fast.\n",
    }),
  );
  // Seed one flag for this slice and one for another story.
  const flagsFile = join(fx.memoryRoot, MEMORY_DIR, "flags.jsonl");
  writeFileSync(
    flagsFile,
    `${JSON.stringify({ note: "notes/loader-fact", citation: "server/a.ts:1-2#00000000", reason: "moved", story: "m1/s1", at: MERGED_AT })}\n${JSON.stringify({ note: "notes/other", citation: "x:1-1#00000000", reason: "moved", story: "m1/s2", at: MERGED_AT })}\n`,
    "utf8",
  );

  const refreshes: [string, string][] = [];
  const distills: string[] = [];
  const captures: unknown[] = [];
  const { ports } = makePorts({
    memory: {
      refresh: async (root, wt) => void refreshes.push([root, wt]),
      distill: async (input) => {
        distills.push(input.story);
        return [];
      },
      captureCorrections: (input) => void captures.push(input),
    },
  });

  await runFactoryTick(fx.root, ports);

  // Merge recorded and story snapshot persisted for future target/tuner windows.
  assert.equal(frontmatter(readFileSync(fx.statePath, "utf8")).merged, MERGED_AT);
  assert.equal(existsSync(join(fx.dir, MERGED_STORY_SNAPSHOT)), true);

  // Refresh, upkeep, distill ran; stale citation went unverified; slice flag dropped while other stayed.
  assert.deepEqual(refreshes, [[fx.memoryRoot, fx.worktree]]);
  assert.deepEqual(distills, ["m1/s1"]);
  const mem = readMemory(fx.memoryRoot);
  assert.equal(mem.notes.find((n) => n.slug === "loader-fact")?.status, "unverified");
  assert.equal(mem.notes.find((n) => n.slug === "keep-tests-fast")?.status, "superseded");
  assert.equal(mem.notes.find((n) => n.slug === "keep-tests-fast")?.extra.promoted_to, "https://example.test/pull/42");

  const remainingFlags = readFileSync(flagsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { story: string });
  assert.deepEqual(remainingFlags.map((f) => f.story), ["m1/s2"]);
  assert.equal(existsSync(join(fx.memoryRoot, MEMORY_DIR, "merges.jsonl")), true);

  // Capture called with repo memoryRoot, slice id, worktree, and PR URL.
  assert.deepEqual(captures, [
    { root: fx.memoryRoot, story: { id: "s1", path: fx.storyFile }, worktree: fx.worktree, prUrl: "https://example.test/pull/42" },
  ]);
});

test("Factory merge never fails when mergeUpkeep or captureCorrections throws or rejects", async () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    for (const captureHook of [
      () => {
        throw new Error("sync boom");
      },
      () => Promise.reject(new Error("async boom")),
    ]) {
      const fx = makeShipFixture({ withMemory: true });
      const { ports, steers } = makePorts({
        memory: {
          mergeUpkeep: async () => {
            throw new Error("upkeep boom");
          },
          captureCorrections: captureHook,
        },
      });

      await runFactoryTick(fx.root, ports);
      await new Promise((r) => setImmediate(r));

      assert.equal(frontmatter(readFileSync(fx.statePath, "utf8")).merged, MERGED_AT);
      assert.equal(frontmatter(readFileSync(fx.storyFile, "utf8")).status, "merged");
      assert.equal(steers.length, 1);
    }
  } finally {
    console.warn = warn;
  }
});

test("Factory records expected result on plan-done, injects it into Implement/Review (not Plan/holdout), and records variance on merge", async () => {
  const fx = makeShipFixture({
    withMemory: true,
    phase: "build",
    ready: "",
    storyExtra: "step: plan\nround: 1\nmemory_arm: memory\n",
  });
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1\n\n## Status\n${MARKERS.planDone}\n\n## Plan\n**Files:**\n- \`server/a.ts\`\n- \`server/b.ts\`\n`,
    "utf8",
  );
  const pastRows = seedMergedSlices(fx.root, fx.mission, 5, { costUsd: 1.5, arm: "memory" });
  const { ports, created } = makePorts({
    cost: { cap: async () => 5, rows: async () => pastRows },
  });

  // Plan completes -> leaveBuild records expected & launches Implement round 1 with ## Expected result.
  const built = await leaveBuild(fx.root, fx.readSlice(), ports, fx.ctx);
  assert.equal(built?.kind, "restarted");
  const metaAfterPlan = frontmatter(readFileSync(fx.storyFile, "utf8"));
  assert.equal(metaAfterPlan.planned_files, "2");
  assert.equal(metaAfterPlan.expected_n, "5");
  assert.equal(metaAfterPlan.expected_shown, "true");
  assert.match(created[0].prompt, /## Expected result\nExpected: \$1\.50, 1 review round, 2 files, from 5 comparable stories\./);

  // Plan step itself never gets ## Expected result.
  const launch = launcher(fx.root, fx.readSlice(), ports, fx.ctx);
  await launch("plan", 1);
  assert.doesNotMatch(created[1].prompt, /## Expected result/);

  // Holdout story gets no ## Expected result even on Implement.
  writeFrontmatter(fx.storyFile, { memory_arm: "holdout" });
  await launch("implement", 1);
  assert.doesNotMatch(created[2].prompt, /## Expected result/);

  // Repo opting out via `"expectedResult": false` gets no ## Expected result.
  writeFrontmatter(fx.storyFile, { memory_arm: "memory" });
  mkdirSync(join(fx.worktree, ".orchestrator"), { recursive: true });
  writeFileSync(join(fx.worktree, ".orchestrator", "pipeline.json"), JSON.stringify({ expectedResult: false }), "utf8");
  await launch("review", 1);
  assert.doesNotMatch(created[3].prompt, /## Expected result/);

  // Merge records ### Actual vs expected and variance JSON onto story + snapshot.
  const sliceRows: TelemetryRow[] = [
    ...pastRows,
    { event: "turn", at: "2026-12-20T09:50:00.000Z", agentId: "ag-s1", initiative: fx.mission, story: "s1", step: "implement", turnCostUsd: 3 } as TelemetryRow,
  ];
  writeFrontmatter(fx.storyFile, { status: "merged", merged_at: MERGED_AT });
  await onFactorySliceMerged(fx.root, fx.readSlice(), { cost: { cap: async () => 5, rows: async () => sliceRows } }, prMerged(), MERGED_AT);

  const storyAfterMerge = readFileSync(fx.storyFile, "utf8");
  assert.match(storyAfterMerge, /### Actual vs expected/);
  const variance = JSON.parse(frontmatter(storyAfterMerge).variance ?? "null") as { costUsd: number; reviewRounds: number };
  assert.equal(variance.costUsd, 2);
  assert.equal(variance.reviewRounds, 1);
  assert.equal(readFileSync(join(fx.dir, MERGED_STORY_SNAPSHOT), "utf8"), storyAfterMerge);
});

test("Factory honors tuning.json for memory-arm seats and reviewRounds, while keeping holdout on defaults", async () => {
  const fx = makeShipFixture({
    withMemory: true,
    repoDir: true,
    phase: "review",
    ready: "",
    storyExtra: "step: review\nround: 1\nmemory_arm: memory\n",
    stateExtra: "- [ ] blocking: server/a.ts:1 — wrong — fix it\n",
  });
  setTuning(fx.memoryRoot, "implementCycles", 3, "test", "2026-12-19T00:00:00Z");
  setTuning(fx.memoryRoot, "reviewRounds", 1, "test", "2026-12-19T00:00:00Z");
  const { ports, created } = makePorts();

  // Memory-arm Plan gets tuned implementCycles cap from memoryRoot.
  const launch = launcher(fx.root, fx.readSlice(), ports, fx.ctx);
  await launch("plan", 1);
  assert.match(created[0].prompt, /Plan at most 3 Implement cycles\./);
  assert.equal(created[0].labels["loop-repo"], fx.memoryRoot);

  // Holdout Plan ignores tuning.
  writeFrontmatter(fx.storyFile, { memory_arm: "holdout" });
  await launch("plan", 1);
  assert.doesNotMatch(created[1].prompt, /Plan at most 3 Implement cycles\./);

  // Holdout Review ignores tuned reviewRounds: 1 and bounces to Implement round 2 instead of blocking.
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1\n\n## Status\n${MARKERS.reviewFailed}\n\n## Review findings\n- [ ] blocking: server/a.ts:1 — wrong — fix it\n`,
    "utf8",
  );
  writeFrontmatter(fx.storyFile, { step: "review", round: 1, memory_arm: "holdout" });
  const holdoutReview = await leaveReview(fx.root, fx.readSlice(), ports, fx.ctx);
  assert.equal(holdoutReview?.kind, "restarted");
  // Failed review round was also recorded into ## Outcome.
  assert.match(readFileSync(fx.storyFile, "utf8"), /### Review round 1/);

  // Memory-arm Review honors tuned reviewRounds: 1 and blocks.
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1\n\n## Status\n${MARKERS.reviewFailed}\n\n## Review findings\n- [ ] blocking: server/a.ts:1 — wrong — fix it\n`,
    "utf8",
  );
  writeFrontmatter(fx.storyFile, { step: "review", round: 1, review_round: 1, memory_arm: "memory" });
  writeFileSync(fx.statePath, readFileSync(fx.statePath, "utf8").replace("phase: build", "phase: review").replace(/agent:.*/, "agent:"));
  const memoryReview = await leaveReview(fx.root, fx.readSlice(), ports, fx.ctx);
  assert.equal(memoryReview?.kind, "waiting");
  assert.equal(frontmatter(readFileSync(fx.statePath, "utf8")).ready, "blocked");
});

test("Factory auto-tuner nudges one bounded setting after 12 non-holdout merged slices over expected, excluding holdout", async () => {
  // First verify 12 holdout slices never trigger tuning.
  const held = makeShipFixture({ withMemory: true, storyExtra: "memory_arm: holdout\n" });
  const heldRows = seedMergedSlices(held.root, held.mission, 12, { costUsd: 3, arm: "holdout", variance: { costUsd: 1.5, reviewRounds: 1, fixAttempts: 0, minutes: 1 } });
  await onFactorySliceMerged(held.root, held.readSlice(), { cost: { cap: async () => 5, rows: async () => heldRows } }, prMerged(), MERGED_AT);
  assert.equal(existsSync(join(held.memoryRoot, TUNER_FILE)), false);
  assert.deepEqual(readTuning(held.memoryRoot).overrides, {});

  // Now verify 12 non-holdout slices with median cost variance 1.5x trigger a bounded nudge.
  const fx = makeShipFixture({ withMemory: true, repoDir: true, storyExtra: "memory_arm: memory\n" });
  const rows = seedMergedSlices(fx.root, fx.mission, 12, {
    costUsd: 3,
    arm: "memory",
    variance: { costUsd: 1.5, reviewRounds: 1, fixAttempts: 0, minutes: 1 },
    memoryRoot: fx.memoryRoot,
  });
  await onFactorySliceMerged(fx.root, fx.readSlice(), { cost: { cap: async () => 5, rows: async () => rows } }, prMerged(), MERGED_AT);

  const overrides = readTuning(fx.memoryRoot).overrides;
  assert.equal(overrides["contextAct.implement"], 80);
  assert.equal(existsSync(join(fx.memoryRoot, TUNER_FILE)), true);
});

test("recordFactoryExpected is a clean no-op when memory is absent", async () => {
  const fx = makeShipFixture({ withMemory: false });
  const before = readFileSync(fx.storyFile, "utf8");
  await recordFactoryExpected(fx.root, fx.readSlice(), "## Plan\n**Files:**\n- `server/a.ts`\n", { cost: { cap: async () => 5, rows: async () => [] } });
  assert.equal(readFileSync(fx.storyFile, "utf8"), before);
});
