import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { memoryArm } from "./holdout";
import { citationHash, type Note, writeNote } from "./memory";

// A home folder of this run's own, so nothing touches the real one.
process.env.HOME = mkdtempSync(join(tmpdir(), "loop-memory-home-"));
const { createContext } = await import("./initiative-loop/context");
const { startStep } = await import("./initiative-loop/steps");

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

// A repo whose root is also the story's worktree, with the story at Plan. `memory` writes a fixture memory:
// an area note and a fact note citing a file that exists here. `seedMemory` is the loop's injected seed.
function fixture(opts: { memory: boolean; seedMemory?: (root: string) => Promise<void> }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "loop-memory-")));
  const dir = join(root, ".harness", "initiatives", "demo");
  const phaseDir = join(dir, "phases", "1-meter");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  mkdirSync(join(root, "server"), { recursive: true });
  writeFileSync(join(root, "server", "a.ts"), SOURCE, "utf8");
  writeFileSync(join(dir, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  writeFileSync(
    join(phaseDir, "stories", "01-story.md"),
    `---\nid: S1\ntitle: Rework the server-harness loader\nstatus: planning\nworkspace: ws1\nworktree: ${root.replaceAll("\\", "/")}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  if (opts.memory) {
    writeNote(root, note({ type: "area", slug: "server-harness", globs: ["server/**"], body: "\nServer area.\n" }));
    writeNote(
      root,
      note({
        slug: "loader-fact",
        area: "server-harness",
        files: ["server/a.ts"],
        citations: [{ path: "server/a.ts", from: 1, to: 2, hash: citationHash(SOURCE.split("\n")) }],
        body: "\nThe loader reads a and b together.\n",
      }),
    );
  }
  const fake = fakeLoopHost([]);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => "dm",
    readAdopted: () => new Set<string>(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
    seedMemory: opts.seedMemory,
  });
  const init = { root, slug: "demo", dir };
  const storyFile = join(phaseDir, "stories", "01-story.md");
  // A host that knows one agent profile, for the second Review.
  fake.host.readRunnerProfiles = async () => ({
    requestId: "fake",
    config: { daemon: { agentProfiles: [{ id: "other", name: "Other", provider: "cursor", model: "claude-opus-5-5" }] } } as never,
  });
  const start = (step: Parameters<typeof startStep>[6] = "plan", extra: Parameters<typeof startStep>[8] = {}) =>
    startStep(ctx, fake.host, DEFAULT_LOOP_CONFIG, init, phaseDir, readStoryFiles(phaseDir)[0]!, step, 1, extra);
  return { fake, start, storyFile, root, phaseDir };
}

test("a Plan start with a memory carries the brief, a loop-brief label and memory_loaded", async () => {
  // Arrange
  const { fake, start, storyFile } = fixture({ memory: true });

  // Act
  await start();

  // Assert: the prompt holds the brief and the fact line; the label counts its lines; the story names what loaded.
  const [created] = fake.created;
  assert.match(created!.prompt ?? "", /## Memory brief/);
  assert.match(created!.prompt ?? "", /The loader reads a and b together\./);
  const section = (created!.prompt ?? "").split("## Memory brief\n")[1]!.split("\nNotes in")[0]!;
  assert.equal(created!.labels["loop-brief"], String(section.split("\n").length));
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.match(meta.memory_loaded ?? "", /notes\/loader-fact/);
  assert.equal(meta.skill_warnings ?? "", "");
});

test("a failing seed leaves the prompt as it was without memory, adds no loop-brief label and warns on the story", async () => {
  // Arrange: one repo whose seed throws, one whose seed succeeds and writes nothing.
  const failing = fixture({
    memory: false,
    seedMemory: async () => {
      throw new Error("no budget");
    },
  });
  const empty = fixture({ memory: false, seedMemory: async () => {} });

  // Act
  await failing.start();
  await empty.start();

  // Assert: the same prompt (each repo's own path aside), no label, and the failure named in skill_warnings.
  const prompt = (run: typeof failing) => (run.fake.created[0]!.prompt ?? "").replaceAll(run.root, "<root>");
  assert.doesNotMatch(prompt(failing), /Memory brief/);
  assert.equal(prompt(failing), prompt(empty));
  assert.equal(failing.fake.created[0]!.labels["loop-brief"], undefined);
  assert.match(frontmatter(readFileSync(failing.storyFile, "utf8")).skill_warnings ?? "", /memory seed failed: no budget/);
  assert.equal(frontmatter(readFileSync(empty.storyFile, "utf8")).skill_warnings ?? "", "");
});

test("with no injected seed and no memory, nothing is seeded and the step starts clean", async () => {
  const { fake, start, storyFile } = fixture({ memory: false });

  await start();

  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]!.labels["loop-brief"], undefined);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).skill_warnings ?? "", "");
});

test("a plain Review start gets the brief, but the second Review does not", async () => {
  // Arrange: two repos with the same fixture memory, each with a commit past origin/main that changes server/a.ts.
  const plain = fixture({ memory: true });
  const second = fixture({ memory: true });
  for (const run of [plain, second]) {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: run.root });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("add", "-A");
    git("commit", "-q", "-m", "work");
  }

  // Act
  await plain.start("review");
  await second.start("review", { second: { profile: "other", paths: ["server/a.ts"] } });

  // Assert
  const plainAgent = plain.fake.created[0]!;
  const secondAgent = second.fake.created[0]!;
  assert.match(plainAgent.prompt ?? "", /## Memory brief/);
  assert.ok(plainAgent.labels["loop-brief"]);
  assert.doesNotMatch(secondAgent.prompt ?? "", /## Memory brief/);
  assert.equal(secondAgent.labels["loop-brief"], undefined);
});

const { createInitiativeLoop } = await import("./initiative-loop");

// A story at Implement whose brief loaded `notes/loader-fact`, with agent a1 live (and a second agent a2 on the
// same story, which is not the story's current agent).
function implementing() {
  const run = fixture({ memory: true });
  writeFrontmatter(run.storyFile, {
    step: "implement",
    round: 1,
    status: "implementing",
    agent: "a1",
    step_started_at: "2026-12-29T09:00:00.000Z",
    memory_step_loaded: "notes/loader-fact",
  });
  mkdirSync(join(run.root, ".harness"), { recursive: true });
  writeFileSync(join(run.root, ".harness", "state.md"), "# S1\n\n## Status\nimplement-running\n", "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": run.root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "implement", "loop-round": "1" };
  const read = (path: string) => ({ type: "tool_call", status: "completed", detail: { type: "read", filePath: join(run.root, path), content: "x" } });
  const edit = (path: string) => ({ type: "tool_call", status: "completed", detail: { type: "edit", filePath: join(run.root, path), newString: "y" } });
  const timeline = [read("server/a.ts"), edit("server/a.ts")];
  run.fake.live.push({ id: "a1", labels, timeline }, { id: "a2", labels, timeline });
  const registry = join(run.root, "registry.json");
  writeFileSync(registry, JSON.stringify([run.root]), "utf8");
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => "dm",
    undefined, undefined, undefined, undefined, undefined, registry,
  );
  const flagsFile = join(run.root, ".harness", "memory", "flags.jsonl");
  const flags = () => (existsSync(flagsFile) ? readFileSync(flagsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const end = (agentId: string, kind = "completed") => loop.onTurnEnded(run.fake.host, { agentId, outcome: { kind }, timeline: run.fake.live.find((a) => a.id === agentId)!.timeline } as never);
  return { ...run, end, flags, read, edit, labels };
}

test("a completed turn end that read a loaded note's file before editing writes one reread flag", async () => {
  const run = implementing();

  await run.end("a1");
  await run.end("a1");

  // One flag for the two turn ends of the same step start.
  assert.deepEqual(
    run.flags().map(({ note, reason, story, step, started, citation }) => ({ note, reason, story, step, started, citation })),
    [{ note: "notes/loader-fact", reason: "reread", story: "S1", step: "implement", started: "2026-12-29T09:00:00.000Z", citation: "" }],
  );
});

test("a turn end from another agent writes no flag", async () => {
  const run = implementing();

  await run.end("a2");

  assert.deepEqual(run.flags(), []);
});

test("a read after the first code edit writes no flag", async () => {
  const run = implementing();
  run.fake.live.find((a) => a.id === "a1")!.timeline = [run.edit("server/b.ts"), run.read("server/a.ts")];

  await run.end("a1");

  assert.deepEqual(run.flags(), []);
});

test("a canceled turn writes no flag", async () => {
  const run = implementing();

  await run.end("a1", "canceled");

  assert.deepEqual(run.flags(), []);
});

test("a step started without a brief clears the last step's loaded notes, so its turn end writes no flag", async () => {
  // Arrange: a second Review start (no brief) over a story whose frontmatter still lists an earlier step's loaded note.
  const run = fixture({ memory: true });
  writeFrontmatter(run.storyFile, { memory_step_loaded: "notes/loader-fact" });

  // Act
  await run.start("review", { second: { profile: "other", paths: ["server/a.ts"] } });

  // Assert
  assert.equal(frontmatter(readFileSync(run.storyFile, "utf8")).memory_step_loaded ?? "", "");
});

test("a failure while recording a reread is a skill_warnings warning, not a thrown turn end", async () => {
  const run = implementing();
  // A directory where flags.jsonl should be makes the append throw.
  mkdirSync(join(run.root, ".harness", "memory", "flags.jsonl"), { recursive: true });

  await run.end("a1");

  assert.match(frontmatter(readFileSync(run.storyFile, "utf8")).skill_warnings ?? "", /memory use tracking failed/);
});

test("a holdout story's Plan prompt has no memory brief and its story keeps memory_arm: holdout", async () => {
  // Arrange: a repo with memory that would brief this story, but the story is marked holdout.
  const { fake, start, storyFile } = fixture({ memory: true });
  writeFrontmatter(storyFile, { memory_arm: "holdout" });

  // Act
  await start();

  // Assert: the step still starts, with no brief, no label and no memory_loaded.
  const [created] = fake.created;
  assert.ok(created);
  assert.doesNotMatch(created.prompt ?? "", /## Memory brief/);
  assert.equal(created.labels["loop-brief"], undefined);
  const meta = frontmatter(readFileSync(storyFile, "utf8"));
  assert.equal(meta.memory_arm, "holdout");
  assert.equal(meta.memory_loaded, undefined);
});

test("a story with no arm gets one written when its first step starts", async () => {
  const { start, storyFile } = fixture({ memory: true });
  // S3 lands in different arms as a bare id (holdout) and as `demo/S3` (memory), so the key is pinned.
  writeFrontmatter(storyFile, { id: "S3" });
  await start();
  assert.equal(memoryArm("S3"), "holdout");
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_arm, memoryArm("demo/S3"));
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).memory_arm, "memory");
});

test("Known mistakes reach a Plan prompt after the brief, and a repo that switches them off gets no section", async () => {
  // Arrange: a memory with a matching correction.
  const { fake, start, storyFile, root } = fixture({ memory: true });
  writeNote(root, note({ type: "correction", category: "testing", slug: "mock-clock", area: "server-harness", count: 2, body: "\nMock the clock in loop tests.\n" }));

  // Act
  await start();

  // Assert: the section follows the brief, and the story names the correction.
  const prompt = fake.created[0]!.prompt ?? "";
  assert.ok(prompt.indexOf("## Known mistakes") > prompt.indexOf("## Memory brief"));
  assert.match(prompt, /Mock the clock in loop tests\. \(×2\)/);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).loaded_corrections, "corrections/testing/mock-clock");

  // Act again: the repo opts out.
  const off = fixture({ memory: true });
  writeNote(off.root, note({ type: "correction", category: "testing", slug: "mock-clock", area: "server-harness", count: 2, body: "\nMock the clock in loop tests.\n" }));
  mkdirSync(join(off.root, ".orchestrator"), { recursive: true });
  writeFileSync(join(off.root, ".orchestrator", "pipeline.json"), JSON.stringify({ knownMistakes: false }), "utf8");
  await off.start();

  // Assert: brief stays, section and record are gone.
  assert.match(off.fake.created[0]!.prompt ?? "", /## Memory brief/);
  assert.doesNotMatch(off.fake.created[0]!.prompt ?? "", /## Known mistakes/);
  assert.equal(frontmatter(readFileSync(off.storyFile, "utf8")).loaded_corrections, undefined);
});

test("Related story: a Plan start gets the previous related story, and Implement does not", async () => {
  // Arrange: an earlier merged story in the initiative that names the same file.
  const { fake, start, storyFile, phaseDir } = fixture({ memory: false });
  writeFileSync(
    join(phaseDir, "stories", "02-earlier.md"),
    "---\nid: S0\ntitle: Earlier\nstatus: merged\nmerged_at: 2026-01-01T00:00:00Z\npr: #7\n---\n\nTouched server/a.ts.\n",
    "utf8",
  );
  writeFileSync(storyFile, readFileSync(storyFile, "utf8").replace("Ship it.", "Ship it in server/a.ts."), "utf8");
  writeFrontmatter(storyFile, { memory_arm: "memory" });

  // Act
  await start("plan");
  await start("implement");

  // Assert
  assert.match(fake.created[0]!.prompt ?? "", /## Previous related story\n- S0 merged/);
  assert.doesNotMatch(fake.created[1]!.prompt ?? "", /## Previous related story/);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).related_shown, "true");
});

// A story at Implement with an expected result set, in a repo with no memory.
const EXPECTED = JSON.stringify({ costUsd: 1.5, reviewRounds: 1, fixAttempts: 0, minutes: 30 });
const withExpected = (storyFile: string) => writeFrontmatter(storyFile, { memory_arm: "memory", planned_files: 2, expected: EXPECTED, expected_n: 6 });

test("Expected result: an Implement start shows the block in the agent's prompt and stamps expected_shown", async () => {
  // Arrange
  const { fake, start, storyFile } = fixture({ memory: false });
  withExpected(storyFile);

  // Act
  await start("implement");

  // Assert: the prompt carries the block and the story records that it was shown.
  assert.match(fake.created[0]!.prompt ?? "", /## Expected result\nExpected: \$1\.50, 1 review round, 2 files, from 6 comparable stories\./);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).expected_shown, "true");
});

test("Expected result: the second Review gets no block and no stamp", async () => {
  // Arrange: a story with expected set and a commit past origin/main, as the second Review needs.
  const { fake, start, storyFile, root } = fixture({ memory: false });
  withExpected(storyFile);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("add", "-A");
  git("commit", "-q", "-m", "work");

  // Act
  await start("review", { second: { profile: "other", paths: ["server/a.ts"] } });

  // Assert
  assert.equal(fake.created.length, 1);
  assert.doesNotMatch(fake.created[0]!.prompt ?? "", /## Expected result/);
  assert.equal(frontmatter(readFileSync(storyFile, "utf8")).expected_shown, undefined);
});
