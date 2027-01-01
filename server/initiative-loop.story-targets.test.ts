import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import type { TelemetryRow } from "./context-telemetry";
import { frontmatter } from "./harness-layout";

// Story targets in the loop: a plan-done turn end writes `planned_files` and `expected` to the story.
// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-story-targets-home-"));
process.env.HOME = home;
const { createInitiativeLoop, initiativeLoopsFile } = await import("./initiative-loop");
const { recordExpected } = await import("./initiative-loop/story-targets");
const { jsonLine } = await import("./story-targets");
const registry = initiativeLoopsFile(home);

const state = (files: string) =>
  `# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange things.\n${files}\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n`;
const FILES_2 = "\n**Files:**\n- `server/a.ts`\n- `server/b.ts`\n";
const NO_FILES = "";

// A repo with the story in Plan and `merged` earlier stories (2 planned files, 1 USD, 60 minutes each).
function planDone(merged: number, planState: string) {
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
    `---\nid: S1\ntitle: Demo story\nstatus: planning\nstep: plan\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: a1\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  const rows: TelemetryRow[] = [];
  for (let i = 0; i < merged; i++) {
    writeFileSync(
      join(stories, `0${i + 2}-old.md`),
      `---\nid: M${i}\ntitle: Old ${i}\nstatus: merged\nmerged_at: 2026-12-0${i + 1}T11:00:00.000Z\nplanned_files: 2\n---\n\n## Goal\n\nDone.\n`,
      "utf8",
    );
    rows.push({ at: `2026-12-0${i + 1}T10:00:00.000Z`, agentId: "x", provider: "claude", step: "implement", used: 1, max: 2, event: "turn", initiative: "demo", story: `M${i}`, turnCostUsd: 1 });
  }
  writeFileSync(join(worktree, ".harness", "state.md"), planState, "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = { kind: "initiative-loop", "loop-repo": root, "loop-initiative": "demo", "loop-phase": "1-meter", "loop-story": "S1", "loop-step": "plan", "loop-round": "1" };
  const fake = fakeLoopHost([{ id: "a1", labels }]);
  const host = { ...fake.host, refreshSession: async (id: string) => { const f = await fake.host.refreshSession(id); return f ? { ...f, status: f.status ?? "idle" } : f; } };
  const loop = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, async () => ({ phases: DEFAULT_PHASES, sources: [] }), async () => null,
    { cap: () => 1000, rows: () => rows },
  );
  const end = () => loop.onTurnEnded(host, { agentId: "a1", outcome: { kind: "completed" } } as never);
  return { root, story, end, meta: () => frontmatter(readFileSync(story, "utf8")) };
}

test("a plan-done turn end writes planned_files and the median of 5 comparable merged stories as expected", async () => {
  const run = planDone(5, state(FILES_2));

  await run.end();

  const meta = run.meta();
  assert.equal(meta.planned_files, "2");
  assert.equal(meta.expected, jsonLine({ costUsd: 1, reviewRounds: 1, fixAttempts: 0, minutes: 60 }));
});

test("plan approval writes planned_paths as the comma list of the plan's files", async () => {
  const run = planDone(5, state(FILES_2));

  await run.end();

  assert.equal(run.meta().planned_paths, "server/a.ts,server/b.ts");
});

test("with fewer than 5 comparable stories it writes planned_files and expected: null", async () => {
  const run = planDone(4, state(FILES_2));

  await run.end();

  assert.equal(run.meta().planned_files, "2");
  assert.equal(run.meta().expected, "null");
});

test("Expected result: expected_n is the count of comparable merged stories the expected came from", async () => {
  // Arrange: 6 comparable stories, one more than the minimum, so n is not just the threshold.
  const run = planDone(6, state(FILES_2));

  // Act
  await run.end();

  // Assert
  assert.equal(run.meta().expected_n, "6");
});

test("Expected result: no expected_n when expected is null", async () => {
  // Arrange: too few comparable stories for an expected result.
  const run = planDone(4, state(FILES_2));

  // Act
  await run.end();

  // Assert: expected is null and there is no n to record.
  assert.equal(run.meta().expected, "null");
  assert.equal(run.meta().expected_n, undefined);
});

test("a plan with no Files list writes no planned_files and expected: null", async () => {
  // Arrange: the loop nudges a plan-done with no Files list before the plan handler runs, so call the helper itself.
  const run = planDone(5, state(NO_FILES));

  // Act
  await recordExpected({} as never, { root: run.root, slug: "demo", dir: "" }, { id: "S1", path: run.story } as never, state(NO_FILES));

  // Assert
  assert.equal(run.meta().planned_files, undefined);
  assert.equal(run.meta().expected, "null");
});

test("a failing telemetry read only warns and writes no expected", async (t) => {
  // Arrange: a readCost whose rows throw, with a plan that has 5 comparable stories.
  const run = planDone(5, state(FILES_2));
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  // Act
  await recordExpected({ readCost: { cap: () => 1, rows: () => { throw new Error("boom"); } } } as never, { root: run.root, slug: "demo", dir: "" }, { id: "S1", path: run.story } as never, state(FILES_2));

  // Assert
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(run.meta().expected, undefined);
});

test("with no readCost (headless loop) expected still reads the telemetry file", async () => {
  // Arrange: 5 comparable stories whose cost lives only in the telemetry file under this run's home.
  const run = planDone(5, state(FILES_2));
  mkdirSync(join(home, ".orchestrator"), { recursive: true });
  const lines = [0, 1, 2, 3, 4].map((i) => ({ at: `2026-12-0${i + 1}T10:00:00.000Z`, agentId: "x", provider: "claude", step: "implement", used: 1, max: 2, event: "turn", initiative: "demo", story: `M${i}`, turnCostUsd: 3 }));
  writeFileSync(join(home, ".orchestrator", "context-telemetry.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

  // Act
  await recordExpected({} as never, { root: run.root, slug: "demo", dir: "" }, { id: "S1", path: run.story } as never, state(FILES_2));

  // Assert: cost and minutes come from the file, not null.
  assert.equal(run.meta().expected, jsonLine({ costUsd: 3, reviewRounds: 1, fixAttempts: 0, minutes: 60 }));
});

// Merge side: `recordMerged` records the actual numbers against the story's `expected`.
const EXPECTED = { costUsd: 1, reviewRounds: 1, fixAttempts: 0, minutes: 60 };

async function merge(expected: string | null, readCost: unknown, worktree?: string) {
  const root = mkdtempSync(join(tmpdir(), "loop-merge-"));
  const dir = join(root, ".harness", "initiatives", "demo");
  const stories = join(dir, "phases", "1-meter", "stories");
  mkdirSync(stories, { recursive: true });
  const path = join(stories, "01-story.md");
  const exp = (expected === null ? "" : `expected: ${expected}\n`) + (worktree ? `worktree: ${worktree}\nbase: main\n` : "");
  writeFileSync(path, `---\nid: S1\ntitle: Demo\nstatus: pr-open\nstep: pr\nround: 1\npr: 7\nplanned_files: 2\n${exp}---\n\n## Goal\n\nShip it.\n`, "utf8");
  const { createContext } = await import("./initiative-loop/context");
  const { recordMerged } = await import("./initiative-loop/pr");
  const { readStoryFiles } = await import("./harness-layout");
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG, readAgentConfig: async () => FALLBACK_AGENT_CONFIG, readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null, readAdopted: () => new Set(), readFactoryRoot: async () => null, registryFile: join(root, "registry.json"),
  });
  ctx.host = fakeLoopHost([]).host;
  ctx.readCost = readCost as never;
  const story = readStoryFiles(join(dir, "phases", "1-meter"))[0];
  await recordMerged(ctx, ctx.host, { root, slug: "demo", dir }, story, { state: "merged", number: 7, url: "u", headSha: "abc", failing: [], mergedAt: "2026-12-01T11:00:00.000Z" } as never);
  const text = readFileSync(path, "utf8");
  return { text, meta: frontmatter(text) };
}
const cost = (rows: TelemetryRow[]) => ({ cap: () => 1000, rows: () => rows });
const turn: TelemetryRow = { at: "2026-12-01T10:00:00.000Z", agentId: "x", provider: "claude", step: "implement", used: 1, max: 2, event: "turn", initiative: "demo", story: "S1", turnCostUsd: 2 };

test("a merge with an expected result adds one Actual vs expected line per metric and writes the variance", async () => {
  const { text, meta } = await merge(jsonLine(EXPECTED), cost([turn]));

  assert.match(text, /### Actual vs expected\n- Cost: \$2\.00 \(expected \$1\.00\)\n- Review rounds: 1 \(expected 1\)\n- Fix attempts: 0 \(expected 0\)\n- Minutes: 60 \(expected 60\)/);
  assert.equal(meta.variance, jsonLine({ costUsd: 2, reviewRounds: 1, fixAttempts: null, minutes: 1 }));
});

test("a merge with expected: null adds the single no-expected line and variance: null", async () => {
  for (const expected of ["null", null]) {
    const { text, meta } = await merge(expected, cost([turn]));

    assert.match(text, /### Actual vs expected\nNo expected result for this story\.\n$/);
    assert.equal(meta.variance, "null");
  }
});

test("a failure in the variance helper only warns: the story is still merged with its Merged outcome", async (t) => {
  const warn = mock.method(console, "warn", () => {});
  t.after(() => warn.mock.restore());

  const { text, meta } = await merge(jsonLine(EXPECTED), { cap: () => 1, rows: () => { throw new Error("boom"); } });

  assert.equal(meta.status, "merged");
  assert.match(text, /### Merged/);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("story targets (variance)")));
});

// A story checkout one commit ahead of main: 7 source lines and 30 test lines added.
function checkout() {
  const repo = mkdtempSync(join(tmpdir(), "loop-net-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "story");
  mkdirSync(join(repo, "server"));
  writeFileSync(join(repo, "server", "a.ts"), "x\n".repeat(7));
  writeFileSync(join(repo, "server", "a.test.ts"), "x\n".repeat(30));
  git("add", ".");
  git("commit", "-q", "-m", "story");
  return repo;
}

test("a merge records the story's net source lines as net_lines, leaving tests out", async (t) => {
  // Arrange: a checkout with 7 source and 30 test lines added
  const repo = checkout();
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  // Act
  const { meta } = await merge(null, cost([turn]), repo);

  // Assert: only the 7 source lines count
  assert.equal(meta.net_lines, "7");
});

test("a merge whose worktree is gone records no net_lines and still merges", async () => {
  // Arrange + Act: the story's worktree path does not exist
  const { meta } = await merge(null, cost([turn]), join(tmpdir(), "no-such-checkout"));

  // Assert: merged, with no net_lines written
  assert.equal(meta.status, "merged");
  assert.equal(meta.net_lines, undefined);
});

// The expected result a step shows: built from the story's own frontmatter, gated like the memory brief.
const { expectedResultFor } = await import("./initiative-loop/story-targets");

// A story with the given frontmatter lines and a worktree whose `.orchestrator/pipeline.json` is `pipeline` (none when null).
function shown(extra: string, pipeline: object | null = null) {
  const dir = mkdtempSync(join(tmpdir(), "loop-shown-"));
  const worktree = join(dir, "wt");
  mkdirSync(join(worktree, ".orchestrator"), { recursive: true });
  if (pipeline) writeFileSync(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline), "utf8");
  const path = join(dir, "01-story.md");
  writeFileSync(path, `---\nid: S1\ntitle: Demo\nstatus: running\nplanned_files: 2\n${extra}---\n\n## Goal\n\nShip it.\n`, "utf8");
  const ctx = { readCost: cost([turn]) } as never;
  return (step: string) => expectedResultFor(ctx, { root: dir, slug: "demo", dir: "" }, { id: "S1", path } as never, worktree, step as never);
}
const SET = `expected: ${jsonLine(EXPECTED)}\nexpected_n: 6\n`;

test("Expected result: implement, review and fix get the expected numbers, planned files, n and the actuals so far", async () => {
  // Arrange: a story with expected set and one telemetry turn costing $2.
  const resultFor = shown(SET);

  // Act + Assert: the same block for each step that shows it; the actuals carry no merge time.
  for (const step of ["implement", "review", "fix"]) {
    assert.deepEqual(await resultFor(step), { costUsd: 1, reviewRounds: 1, files: 2, n: 6, actual: { costUsd: 2, reviewRounds: 1, fixAttempts: 0 } });
  }
});

test("Expected result: no n when the story has no expected_n", async () => {
  const result = await shown(`expected: ${jsonLine(EXPECTED)}\n`)("implement");

  assert.equal(result?.costUsd, 1);
  assert.equal(result?.n, undefined);
});

test("Expected result: null for expected null, missing or bad", async () => {
  // Each of these is a story with nothing to show, next to the set one that does.
  assert.notEqual(await shown(SET)("implement"), null);
  for (const extra of ["expected: null\n", "", "expected: {not json\n"]) {
    assert.equal(await shown(extra)("implement"), null);
  }
});

test("Expected result: null for a holdout story", async () => {
  assert.notEqual(await shown(SET)("review"), null);
  assert.equal(await shown(`${SET}memory_arm: holdout\n`)("review"), null);
});

test("Expected result: null when the repo sets expectedResult to false", async () => {
  assert.notEqual(await shown(SET, { expectedResult: true })("fix"), null);
  assert.equal(await shown(SET, { expectedResult: false })("fix"), null);
});

test("Expected result: null for the plan and pr steps", async () => {
  const resultFor = shown(SET);

  assert.notEqual(await resultFor("implement"), null);
  assert.equal(await resultFor("plan"), null);
  assert.equal(await resultFor("pr"), null);
});

test("Expected result: null when the expected cost or review rounds is null", async () => {
  const partial = (over: object) => `expected: ${jsonLine({ ...EXPECTED, ...over })}\nexpected_n: 6\n`;

  assert.notEqual(await shown(SET)("implement"), null);
  assert.equal(await shown(partial({ costUsd: null }))("implement"), null);
  assert.equal(await shown(partial({ reviewRounds: null }))("implement"), null);
});

test("Expected result: a telemetry read failure warns and gives null, not a throw", async () => {
  // Arrange: a story with expected set whose cost read throws.
  const warn = mock.method(console, "warn", () => {});
  const dir = mkdtempSync(join(tmpdir(), "loop-shown-"));
  const path = join(dir, "01-story.md");
  writeFileSync(path, `---\nid: S1\ntitle: Demo\nstatus: running\nplanned_files: 2\n${SET}---\n\n## Goal\n\nShip it.\n`, "utf8");
  const ctx = {
    readCost: () => {
      throw new Error("no telemetry");
    },
  } as never;

  // Act
  const result = await expectedResultFor(ctx, { root: dir, slug: "demo", dir: "" }, { id: "S1", path } as never, null, "implement");

  // Assert
  assert.equal(result, null);
  assert.equal(warn.mock.callCount(), 1);
  warn.mock.restore();
});
