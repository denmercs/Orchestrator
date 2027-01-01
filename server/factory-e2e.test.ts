import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import {
  type E2ePorts,
  type E2eRun,
  noteMergeForFullSuite,
  nightlySuite,
  parseE2eLog,
  readFullSchedule,
  shipSuite,
  suiteRunning,
} from "./factory-e2e";
import { factoryDir, sliceDir } from "./factory-layout";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { frontmatter } from "./harness-layout";
import { qaE2eLine, quickpressSeatLines } from "./quickpress-rea-factory";
import { shipProvenLines } from "./factory-stuck-cap";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

const LOG_FAILED = [
  "Running 3 tests using 1 worker",
  "  ✓  1 [chromium] › e2e\\quick-builder.preview.spec.ts:10:5 › preview opens (12.0s)",
  "  x  2 [chromium] › e2e\\quick-builder.inspector.spec.ts:818:6 › Feature: Group position › sticky persists (44.3s)",
  "",
  "  1) [chromium] › e2e\\quick-builder.inspector.spec.ts:818:6 › Feature: Group position › sticky persists ",
  "    Error: expect(locator).toBeAttached() failed",
  "",
  "  1 failed",
  "    [chromium] › e2e\\quick-builder.inspector.spec.ts:818:6 › Feature: Group position › sticky persists ",
  "  1 flaky",
  "    [chromium] › e2e\\quick-builder.code-dialog.spec.ts:5:1 › opens",
  "  1 passed (2.1m)",
].join("\n");
const STICKY = "e2e/quick-builder.inspector.spec.ts › Feature: Group position › sticky persists";

test("noteMergeForFullSuite queues a full run every N merges", () => {
  const root = mkdtempSync(join(tmpdir(), "e2e-sched-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const home = factoryDir(root);
  mkdirSync(join(home, "missions", "m1"), { recursive: true });
  noteMergeForFullSuite(root, "m1", 3);
  noteMergeForFullSuite(root, "m1", 3);
  assert.equal(readFullSchedule(root, "m1").merges_since_full, 2);
  noteMergeForFullSuite(root, "m1", 3);
  assert.equal(readFullSchedule(root, "m1").pending_full, true);
});

test("the Playwright summary gives counts and the failing tests without line numbers", () => {
  assert.deepEqual(parseE2eLog(LOG_FAILED), { passed: 1, failed: 1, flaky: 1, skipped: 0, failing: [STICKY] });
  assert.deepEqual(parseE2eLog("Running 2 tests using 1 worker\n  2 passed (40.0s)\n").failing, []);
});

// A fake runner: records starts and statuses; `finish` writes the log and exit code the real runner would.
function fakeE2e() {
  const runs: E2eRun[] = [];
  const statuses: { sha: string; state: string; description: string }[] = [];
  const ready: string[] = [];
  const live = new Set<number>();
  const e2e: E2ePorts = {
    start: (run) => {
      runs.push(run);
      const pid = 1000 + runs.length;
      live.add(pid);
      return pid;
    },
    alive: (pid) => live.has(pid),
    postStatus: async (_cwd, sha, state, _context, description) => void statuses.push({ sha, state, description }),
    markReady: async (_cwd, pr) => void ready.push(pr),
    head: async () => "main0000sha",
  };
  const finish = (log: string, code: number) => {
    const run = runs.at(-1)!;
    writeFileSync(run.log, log);
    writeFileSync(run.exit, String(code));
    live.delete(1000 + runs.length);
  };
  const kill = () => live.clear();
  return { e2e, runs, statuses, ready, finish, kill };
}

const MISSION =
  "e2e_ship: node scripts/run-e2e-ship-gate.mjs --watchdog\ne2e_full: npx playwright test\ne2e_cwd: quickpress-builder\ne2e_before: yarn build:builder";

function factory({ mission = MISSION, phase = "ship", state = "", kind = "ship" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "e2e-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\npr-done\n");
  const home = factoryDir(root);
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), `---\n${mission}\n---\nOutcome: one slice lands.\n`);
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "proof.md"), "build-done\n");
  const story = join(root, "story.md");
  put(story, "---\nid: s1\nstep: review\nround: 1\n---\n# Story\n");
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: on\nkind: ${kind}\nworktree: ${worktree}\nstory: ${story}\n${state}\n---\n`);
  return { root, worktree, dir, stateFile: join(dir, "state.md") };
}

const sliceOf = (_root: string, dir: string): FactorySlice => ({
  id: "s1",
  mission: "m1",
  state: parseSliceState(frontmatter(readFileSync(join(dir, "state.md"), "utf8"))),
  spec: "",
  design: "",
  proof: "build-done\n",
});
const fields = (file: string) => frontmatter(readFileSync(file, "utf8"));

test("the full suite starts once per PR head, posts pending, and reports the failing tests when it ends", async () => {
  const { root, worktree, dir, stateFile } = factory();
  const fake = fakeE2e();
  const ports = { e2e: fake.e2e };
  const pr = { number: "41", headSha: "abc12345ffff" };

  const started = await shipSuite(root, sliceOf(root, dir), ports, pr);
  assert.equal(started.state, "running");
  assert.equal(fake.runs.length, 1);
  assert.equal(fake.runs[0]!.cwd, join(worktree, "quickpress-builder"));
  assert.equal(fake.runs[0]!.before, "yarn build:builder");
  assert.deepEqual(fake.statuses.at(-1), { sha: pr.headSha, state: "pending", description: "ship smoke+story e2e running locally" });
  assert.ok(suiteRunning(root, "m1", fake.e2e), "it holds the shared site");

  assert.equal((await shipSuite(root, sliceOf(root, dir), ports, pr)).state, "running");
  assert.equal(fake.runs.length, 1, "no second run on the same head");

  fake.finish(LOG_FAILED, 1);
  const done = await shipSuite(root, sliceOf(root, dir), ports, pr);
  assert.equal(done.state, "failed");
  assert.match((done as { report: string }).report, /new on this branch\):\n- e2e\/quick-builder\.inspector\.spec\.ts › Feature: Group position › sticky persists/);
  assert.deepEqual(fake.statuses.at(-1), { sha: pr.headSha, state: "failure", description: "1 failed, 1 passed" });
  assert.equal(fields(stateFile).e2e_state, "failed");
  assert.ok(existsSync(join(dir, "logs", "e2e-abc12345-failing.txt")));
  assert.equal(suiteRunning(root, "m1", fake.e2e), null, "the site is free again");

  // A fix pushes a new head: the suite runs again on it.
  const next = await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "def67890aaaa" });
  assert.equal(next.state, "running");
  assert.equal(fake.runs.length, 2);
  fake.finish("Running 3 tests using 1 worker\n  3 passed (2.0m)\n", 0);
  const green = await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "def67890aaaa" });
  assert.equal(green.state, "passed");
  assert.deepEqual(fake.statuses.at(-1), { sha: "def67890aaaa", state: "success", description: "3 passed" });
});

test("evidence_check: a new head with the same tree keeps the finished result; a changed tree runs again", async () => {
  const { root, dir, stateFile } = factory({ mission: `${MISSION}\nevidence_check: on` });
  const fake = fakeE2e();
  const trees: Record<string, string> = { aaa11111aaaa: "tree-one", bbb22222bbbb: "tree-one", ccc33333cccc: "tree-two" };
  fake.e2e.tree = async (_cwd, sha) => trees[sha] ?? "";
  const ports = { e2e: fake.e2e };

  await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "aaa11111aaaa" });
  assert.equal(fields(stateFile).e2e_tree, "tree-one");
  fake.finish("Running 3 tests using 1 worker\n  3 passed (2.0m)\n", 0);
  assert.equal((await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "aaa11111aaaa" })).state, "passed");

  // Same tree, new head (a merge from main that changed nothing): no run, the result carries over and is posted on it.
  const carried = await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "bbb22222bbbb" });
  assert.equal(carried.state, "passed");
  assert.equal(fake.runs.length, 1, "no rerun on the same tree");
  assert.equal(fields(stateFile).e2e_sha, "bbb22222bbbb");
  assert.deepEqual(fake.statuses.at(-1), { sha: "bbb22222bbbb", state: "success", description: "3 passed (same tree as aaa11111; not rerun)" });
  assert.equal((await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "bbb22222bbbb" })).state, "passed");
  assert.equal(fake.runs.length, 1);

  // A different tree runs again.
  const next = await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "ccc33333cccc" });
  assert.equal(next.state, "running");
  assert.equal(fake.runs.length, 2);
  assert.equal(fields(stateFile).e2e_tree, "tree-two");
});

test("without evidence_check a new head runs the suite again even with the same tree", async () => {
  const { root, dir } = factory();
  const fake = fakeE2e();
  fake.e2e.tree = async () => "tree-one";
  const ports = { e2e: fake.e2e };
  await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "aaa11111aaaa" });
  fake.finish("Running 3 tests using 1 worker\n  3 passed (2.0m)\n", 0);
  await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "aaa11111aaaa" });
  assert.equal((await shipSuite(root, sliceOf(root, dir), ports, { number: "41", headSha: "bbb22222bbbb" })).state, "running");
  assert.equal(fake.runs.length, 2);
});

test("tests already failing on main in the nightly run don't fail the story", async () => {
  const { root, dir } = factory();
  put(join(factoryDir(root), "missions", "m1", "e2e-nightly.json"), JSON.stringify({ date: "2026-12-03", state: "done", failing: [STICKY] }));
  const fake = fakeE2e();
  const pr = { number: "41", headSha: "abc12345ffff" };
  await shipSuite(root, sliceOf(root, dir), { e2e: fake.e2e }, pr);
  fake.finish(LOG_FAILED, 1);
  const done = await shipSuite(root, sliceOf(root, dir), { e2e: fake.e2e }, pr);
  assert.equal(done.state, "passed");
  assert.match(fake.statuses.at(-1)!.description, /1 already failing on main/);
  assert.match((done as { report: string }).report, /Also failing on main/);
});

test("a run that died is rerun, twice at most, then it fails and the manager hears", async () => {
  const { root, dir, stateFile } = factory();
  const fake = fakeE2e();
  const said: string[] = [];
  const ports = { e2e: fake.e2e, steer: async (line: string) => void said.push(line) };
  const pr = { number: "41", headSha: "abc12345ffff" };
  await shipSuite(root, sliceOf(root, dir), ports, pr);
  for (let i = 0; i < 2; i += 1) {
    fake.kill();
    assert.equal((await shipSuite(root, sliceOf(root, dir), ports, pr)).state, "running");
  }
  assert.equal(fake.runs.length, 3);
  fake.kill();
  const gave = await shipSuite(root, sliceOf(root, dir), ports, pr);
  assert.equal(gave.state, "failed");
  assert.equal(fake.statuses.at(-1)!.state, "error");
  assert.equal(fields(stateFile).e2e_state, "failed");
  assert.equal(said.length, 1);
});

test("the setup check and another run on the site keep the suite from starting", async () => {
  const down = factory({ mission: `${MISSION}\npreflight: http://127.0.0.1:8888/` });
  const fake = fakeE2e();
  const waiting = await shipSuite(down.root, sliceOf(down.root, down.dir), { e2e: fake.e2e, probe: async () => "HTTP 500" }, { number: "1", headSha: "aaa11111" });
  assert.equal(waiting.state, "waiting");
  assert.equal(fake.runs.length, 0);

  const busy = factory();
  put(join(factoryDir(busy.root), "missions", "m1", "e2e.lock"), JSON.stringify({ owner: "nightly@2026-12-04", pid: 77, started: "x" }));
  const held = await shipSuite(busy.root, sliceOf(busy.root, busy.dir), { e2e: { ...fake.e2e, alive: (pid) => pid === 77 } }, { number: "1", headSha: "aaa11111" });
  assert.match((held as { why: string }).why, /another full suite run \(nightly@2026-12-04\)/);
});

function shipPorts(fake: ReturnType<typeof fakeE2e>, prState: "green" | "pending", head = "abc12345ffff") {
  const opened: { draft?: boolean }[] = [];
  const said: string[] = [];
  const paseo: TickPaseo = {
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    steer: async (line) => void said.push(line),
    agents: { ref: () => ({ refresh: async () => null }), create: async () => ({ id: "x" }) } as unknown as TickPaseo["agents"],
    openPr: async (_cwd, input) => {
      opened.push(input);
      return { number: 41, url: "https://example.invalid/pr/41" };
    },
    prStatus: async () => ({ state: prState, number: 41, url: "https://example.invalid/pr/41", headSha: head, failing: [] }),
    e2e: fake.e2e,
  };
  return { paseo, opened, said };
}

test("ship opens a draft PR, waits for the local suite even with CI green, then marks it ready", async () => {
  const { root, stateFile } = factory();
  const fake = fakeE2e();
  const { paseo, opened, said } = shipPorts(fake, "green");
  await runFactoryTick(root, paseo);
  assert.equal(opened[0]?.draft, true, "a draft while the suite runs");

  const waiting = await runFactoryTick(root, paseo);
  assert.match((waiting as { why: string }).why, /CI is green; the ship e2e gate started/);
  assert.equal(fields(stateFile).ready, undefined, "not ready on CI alone");

  fake.finish("Running 3 tests using 1 worker\n  3 passed (2.0m)\n", 0);
  await runFactoryTick(root, paseo);
  assert.deepEqual(fake.ready, ["41"]);
  assert.equal(fields(stateFile).ready, "ci");
  assert.match(said.at(-1)!, /full browser suite passed locally \(3 passed\)/);
});

test("a mission without e2e_full ships as before: no draft, ready on CI", async () => {
  const { root, stateFile } = factory({ mission: "round_cap: 3" });
  const fake = fakeE2e();
  const { paseo, opened } = shipPorts(fake, "green");
  await runFactoryTick(root, paseo);
  assert.equal(opened[0]?.draft, undefined);
  await runFactoryTick(root, paseo);
  assert.equal(fields(stateFile).ready, "ci");
  assert.equal(fake.runs.length, 0);
});

test("while a full run holds the site, a test seat waits", async () => {
  const { root } = factory({ phase: "test" });
  const fake = fakeE2e();
  put(join(factoryDir(root), "missions", "m1", "e2e.lock"), JSON.stringify({ owner: "s9@abc", pid: 55, started: "x" }));
  const created: string[] = [];
  const result = await runFactoryTick(root, {
    agents: { ref: () => ({ refresh: async () => null }), create: async () => {
      created.push("x");
      return { id: "x" };
    } } as unknown as TickPaseo["agents"],
    e2e: { ...fake.e2e, alive: (pid) => pid === 55 },
  });
  assert.equal(created.length, 0);
  assert.match((result as { why: string }).why, /full browser suite run \(s9@abc\) is using the preview site/);
});

test("the scheduled full run starts on weekly slot or merge queue and opens one new-failure slice", async () => {
  const { root } = factory({ mission: `${MISSION}\ne2e_full_weekly: Sun 23:00\ne2e_full_tz: America/Chicago\ne2e_merge_full_every: 5` });
  const repo = join(root, "main-checkout");
  mkdirSync(repo, { recursive: true });
  put(join(factoryDir(root), "missions", "m1", "e2e-nightly.json"), JSON.stringify({ state: "done", failing: [] }));
  const fake = fakeE2e();
  const said: string[] = [];
  // Saturday evening CST — not due
  const sat = new Date("2026-12-06T04:00:00.000Z");
  await nightlySuite(root, "m1", repo, { e2e: fake.e2e, steer: async (line: string) => void said.push(line), now: () => sat.getTime() });
  assert.equal(fake.runs.length, 0);

  // Sunday 11:30 PM CST on 2026-12-06 (2026-12-07T05:30:00Z)
  const sun = new Date("2026-12-07T05:30:00.000Z");
  await nightlySuite(root, "m1", repo, { e2e: fake.e2e, steer: async (line: string) => void said.push(line), now: () => sun.getTime() });
  assert.equal(fake.runs.length, 1);
  assert.equal(fake.runs[0]!.cwd, join(repo, "quickpress-builder"));
  assert.ok(fake.runs[0]!.env?.E2E_FULL_REPORT);

  const nightlyPath = join(factoryDir(root), "missions", "m1", "e2e-nightly.json");
  const running = JSON.parse(readFileSync(nightlyPath, "utf8")) as { log: string; report: string };
  fake.finish(LOG_FAILED, 1);
  writeFileSync(running.report, JSON.stringify({ failing: [STICKY], new: [STICKY], flaky: [] }), "utf8");
  await nightlySuite(root, "m1", repo, { e2e: fake.e2e, steer: async (line: string) => void said.push(line), now: () => sun.getTime() + 60_000 });
  assert.match(said[0]!, /Scheduled full suite on main/);
  assert.match(said[0]!, /m1-e2e-full-new-failures/);
  const saved = JSON.parse(readFileSync(nightlyPath, "utf8")) as { failing: string[] };
  assert.deepEqual(saved.failing, [STICKY]);
});

test("seat lines tier the browser tests: builder runs its own test, QA its area, the full suite waits for ship", () => {
  const slice = { mission: "quickpress-rea", state: parseSliceState({ kind: "ship" }) } as FactorySlice;
  assert.match(quickpressSeatLines(slice, "builder").join("\n"), /only this story's own browser test/);
  assert.ok(quickpressSeatLines(slice, "qa", true).includes(qaE2eLine(true)));
  assert.match(qaE2eLine(true), /plugin runs it once on the PR head at ship/);
  assert.match(qaE2eLine(false), /full suite only when the spec asks/);
  const proven = "---\nship_proven: on\nfollow_up: s-e2e\n---\n";
  assert.match(shipProvenLines(proven, "qa", true).join("\n"), /plugin runs the full suite on the PR head at ship/);
  assert.match(shipProvenLines(proven, "qa", false).join("\n"), /Run the repo's full browser \(e2e\) suite/);
});

test("applyFullSuiteReport uses mission repo instead of hard-coded Windows path", async () => {
  const { applyFullSuiteReport, fullSuiteSlices } = await import("./factory-e2e-full-schedule");
  const root = mkdtempSync(join(tmpdir(), "e2e-sched-"));
  try {
    const missionDir = join(root, ".harness", "factory", "missions", "quickpress-rea");
    mkdirSync(missionDir, { recursive: true });
    writeFileSync(join(missionDir, "mission.md"), "---\nrepo: ~/Studio/QuickPress-wave1-mapper\n---\nOutcome.\n", "utf8");
    writeFileSync(join(missionDir, "e2e-nightly.json"), JSON.stringify({ failing: ["e2e/old.spec.ts › old"] }), "utf8");
    applyFullSuiteReport(
      root,
      "quickpress-rea",
      "abcdef1234567890",
      { failing: ["e2e/old.spec.ts › old", "e2e/new.spec.ts › fresh"] },
      "2 failed, 10 passed",
    );
    const ids = fullSuiteSlices(root, "quickpress-rea");
    const freshState = readFileSync(join(missionDir, "slices", ids.newFailures, "state.md"), "utf8");
    const baseState = readFileSync(join(missionDir, "slices", ids.backlog, "state.md"), "utf8");
    assert.match(freshState, /^repo: ~\/Studio\/QuickPress-wave1-mapper$/m);
    assert.match(baseState, /^repo: ~\/Studio\/QuickPress-wave1-mapper$/m);
    assert.doesNotMatch(freshState, /C:\/Users\/denme/);
    assert.doesNotMatch(baseState, /C:\/Users\/denme/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [name, frontLine, prefix] of [
  ["e2e_full_slice_prefix keeps a chosen id shape", "e2e_full_slice_prefix: legacy\n", "legacy"],
  ["a mission with no prefix names the slices after its id", "", "m2"],
  ["a blank prefix falls back to the mission id", "e2e_full_slice_prefix:\n", "m2"],
] as const) {
  test(`full-suite slice ids: ${name}`, async () => {
    const { applyFullSuiteReport } = await import("./factory-e2e-full-schedule");
    const root = mkdtempSync(join(tmpdir(), "e2e-sched-"));
    try {
      // Arrange: mission m2 with the given prefix line (or none) and one baseline failure
      const missionDir = join(root, ".harness", "factory", "missions", "m2");
      mkdirSync(missionDir, { recursive: true });
      writeFileSync(join(missionDir, "mission.md"), `---\n${frontLine}---\nOutcome.\n`, "utf8");
      writeFileSync(join(missionDir, "e2e-nightly.json"), JSON.stringify({ failing: ["e2e/old.spec.ts › old"] }), "utf8");
      // Act: report one baseline and one new failure
      const line = applyFullSuiteReport(root, "m2", "abcdef1234567890", { failing: ["e2e/old.spec.ts › old", "e2e/new.spec.ts › fresh"] }, "2 failed");
      const fresh = `${prefix}-e2e-full-new-failures`;
      const backlog = `${prefix}-e2e-baseline-backlog`;
      // Assert: both slices and the steer line use the prefix, or the mission id when there is none
      assert.match(readFileSync(join(missionDir, "slices", fresh, "spec.md"), "utf8"), new RegExp(`^# ${fresh}$`, "m"));
      assert.match(readFileSync(join(missionDir, "slices", backlog, "spec.md"), "utf8"), new RegExp(`^# ${backlog}$`, "m"));
      assert.ok(line.includes(`slice ${fresh} `));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
