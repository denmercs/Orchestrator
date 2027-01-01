import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { factoryVerifyStep, shipSwitchOn } from "./factory-verify-gate";
import { runBuildGate } from "./factory-block";
import { readFactory, sliceDir } from "./factory-layout";
import type { TickPaseo } from "./factory-tick";
import { GuardrailRefusal } from "./guardrail-calls";
import { frontmatter } from "./harness-layout";
import type { VerifyCommand, VerifyJob, VerifyResult, VerifyState } from "../shared/verify";
import type { VerifyDriver } from "./verify-gate";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

// A one-slice factory in build. `pipeline` is the worktree's `.orchestrator/pipeline.json` (none when absent).
function factory({ kind = "ship", mission = "", state = "", pipeline }: { kind?: string; mission?: string; state?: string; pipeline?: object } = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-verify-"));
  roots.push(root);
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  if (pipeline) put(join(worktree, ".orchestrator", "pipeline.json"), JSON.stringify(pipeline));
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), `---\n${mission}\n---\nOutcome: one slice lands.\n`);
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "state.md"), `---\nphase: build\nrun: on\nkind: ${kind}\nworktree: ${worktree}\n${state}\n---\n`);
  const slice = () => readFactory(root).missions[0]!.slices[0]!;
  const fields = () => frontmatter(readFileSync(join(dir, "state.md"), "utf8"));
  return { root, dir, worktree, slice, fields };
}

const never: VerifyDriver = {
  start: async () => assert.fail("no run may start"),
  read: () => assert.fail("no run may be read"),
  finish: async () => assert.fail("no run may finish"),
  snapshot: async () => null,
};

describe("shipSwitchOn verify_gate", () => {
  test("is on for a ship slice with nothing set", () => {
    const { root, slice } = factory();
    assert.equal(shipSwitchOn(root, slice(), "verify_gate"), true);
  });

  test("mission `verify_gate: off` turns it off", () => {
    const { root, slice } = factory({ mission: "verify_gate: off" });
    assert.equal(shipSwitchOn(root, slice(), "verify_gate"), false);
  });

  test("the slice's own `on` beats the mission's `off`", () => {
    const { root, slice } = factory({ mission: "verify_gate: off", state: "verify_gate: on" });
    assert.equal(shipSwitchOn(root, slice(), "verify_gate"), true);
  });

  test("the slice's own `off` beats the mission's `on`", () => {
    const { root, slice } = factory({ mission: "verify_gate: on", state: "verify_gate: off" });
    assert.equal(shipSwitchOn(root, slice(), "verify_gate"), false);
  });

  test("a scout slice is never gated", () => {
    const { root, slice } = factory({ kind: "scout", state: "verify_gate: on" });
    assert.equal(shipSwitchOn(root, slice(), "verify_gate"), false);
  });
});

describe("shipSwitchOn second_review", () => {
  test("is on for a ship slice with nothing set", () => {
    const { root, slice } = factory();
    assert.equal(shipSwitchOn(root, slice(), "second_review"), true);
  });

  test("mission `second_review: off` turns it off, and the slice wins both ways", () => {
    const off = factory({ mission: "second_review: off" });
    assert.equal(shipSwitchOn(off.root, off.slice(), "second_review"), false);
    const on = factory({ mission: "second_review: off", state: "second_review: on" });
    assert.equal(shipSwitchOn(on.root, on.slice(), "second_review"), true);
    const own = factory({ mission: "second_review: on", state: "second_review: off" });
    assert.equal(shipSwitchOn(own.root, own.slice(), "second_review"), false);
  });

  test("does not read the verify_gate key, and a scout is off", () => {
    const a = factory({ mission: "verify_gate: off" });
    assert.equal(shipSwitchOn(a.root, a.slice(), "second_review"), true);
    const b = factory({ kind: "scout" });
    assert.equal(shipSwitchOn(b.root, b.slice(), "second_review"), false);
  });
});

describe("factoryVerifyStep without a run", () => {
  test("a repo with no verify config passes and records it", async () => {
    // Arrange: no pipeline.json in the worktree
    const { root, slice, fields } = factory();
    // Act
    const problems = await factoryVerifyStep(root, slice(), "abc123", { driver: never });
    // Assert: nothing for the builder, and the record says why nothing ran
    assert.deepEqual(problems, []);
    assert.equal(fields().verify_result, "no verify config");
    assert.equal(fields().verify_result_sha, "abc123");
  });

  test("a pipeline.json with no verify block counts as no config", async () => {
    const { root, slice, fields } = factory({ pipeline: { lint: "node lint.js" } });
    assert.deepEqual(await factoryVerifyStep(root, slice(), "abc123", { driver: never }), []);
    assert.equal(fields().verify_result, "no verify config");
  });

  test("the off switch passes, records `off` and starts nothing", async () => {
    const { root, slice, fields } = factory({ mission: "verify_gate: off", pipeline: { verify: { commands: ["node check.js"] } } });
    assert.deepEqual(await factoryVerifyStep(root, slice(), "abc123", { driver: never }), []);
    assert.equal(fields().verify_result, "off");
  });

  test("a scout slice passes and writes no record", async () => {
    const { root, slice, fields } = factory({ kind: "scout", pipeline: { verify: { commands: ["node check.js"] } } });
    assert.deepEqual(await factoryVerifyStep(root, slice(), "abc123", { driver: never }), []);
    assert.equal(fields().verify_result, undefined);
  });
});

// A driver whose runner is scripted: `states` are what `read` answers in turn (the last one repeats).
function fakeDriver(states: VerifyState[]) {
  const calls = { started: [] as VerifyJob[], finished: [] as string[], read: 0 };
  const driver: VerifyDriver = {
    start: async (job) => {
      calls.started.push(job);
      return { jobId: `job-${calls.started.length}` };
    },
    read: () => states[Math.min(calls.read++, states.length - 1)]!,
    finish: async (jobId) => void calls.finished.push(jobId),
    snapshot: async () => null,
  };
  return { driver, calls };
}

const PIPELINE = { verify: { commands: ["node check.js"] }, lint: "node lint.js" };
const result = (ok: boolean, commands: VerifyCommand[]): VerifyResult => ({ sha: "abc123", tree: "t", ok, commands, reason: null, scope: "off" });
const done = (ok: boolean, commands: VerifyCommand[]): VerifyState => ({ state: "done", result: result(ok, commands) });
// The step's problem list; fails on a `{ setup }` answer.
const list = (step: string[] | { setup: string } | null) => (step !== null && !Array.isArray(step) ? assert.fail(step.setup) : step);
const row = (cmd: string, exit: number | null, tail = "", extra: Partial<VerifyCommand> = {}): VerifyCommand => ({ cmd, exit, ms: 5, tail, ...extra });

describe("factoryVerifyStep with a run", () => {
  test("starts the repo's verify on the head, records the job and answers waiting", async () => {
    // Arrange
    const { root, slice, worktree, fields } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([{ state: "running" }]);
    // Act: first tick starts it, second tick polls it
    const first = await factoryVerifyStep(root, slice(), "abc123", { driver });
    const second = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert: waiting both times; one start with the verify config (no scope check) on this head
    assert.equal(first, null);
    assert.equal(second, null);
    assert.equal(calls.started.length, 1);
    assert.equal(calls.started[0]!.repo, worktree);
    assert.equal(calls.started[0]!.sha, "abc123");
    assert.equal(calls.started[0]!.config.scope, "off");
    assert.equal(calls.started[0]!.config.lint, "node lint.js");
    assert.deepEqual(calls.started[0]!.config.commands, ["node check.js"]);
    assert.equal(fields().verify_job, "job-1");
    assert.equal(fields().verify_job_sha, "abc123");
  });

  test("a failing command goes back as a problem with the command and its tail, and the result is logged", async () => {
    // Arrange
    const { root, dir, slice, fields } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([{ state: "running" }, done(false, [row("node check.js", 1, "expected 2, got 3")])]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    const problems = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert: the text names the command, exit and tail; the full result is on disk; the job is cleaned up and cleared
    assert.equal(list(problems)?.length, 1);
    assert.match(list(problems)![0]!, /`node check\.js` failed \(exit 1\):\nexpected 2, got 3/);
    assert.equal(fields().verify_result, "fail");
    assert.equal(fields().verify_result_sha, "abc123");
    assert.equal(fields().verify_job, undefined);
    assert.deepEqual(calls.finished, ["job-1"]);
    const log = JSON.parse(readFileSync(join(dir, "logs", "verify-gate.json"), "utf8"));
    assert.equal(log.ok, false);
    assert.equal(log.commands[0].cmd, "node check.js");
  });

  test("a passing run passes, records it, and is not run again on the same head", async () => {
    // Arrange
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([done(true, [row("node check.js", 0)])]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    const first = await factoryVerifyStep(root, slice(), "abc123", { driver });
    const again = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert
    assert.deepEqual(first, []);
    assert.deepEqual(again, []);
    assert.equal(fields().verify_result, "pass");
    assert.equal(calls.started.length, 1);
  });

  test("a failing lint row says it ran on the changed files", async () => {
    const { root, slice } = factory({ pipeline: PIPELINE });
    const { driver } = fakeDriver([done(false, [row("node lint.js", 1, "a.js: bad", { kind: "lint", lintFiles: 1 })])]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    const problems = await factoryVerifyStep(root, slice(), "abc123", { driver });
    assert.match(list(problems)![0]!, /`node lint\.js` failed on the changed files \(exit 1\)/);
  });

  test("a new head cleans up the older head's job and starts again", async () => {
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([{ state: "running" }]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    await factoryVerifyStep(root, slice(), "def456", { driver });
    assert.deepEqual(calls.finished, ["job-1"]);
    assert.equal(fields().verify_job, "job-2");
    assert.equal(fields().verify_job_sha, "def456");
  });

  test("a run that could not run is a problem that says so", async () => {
    const { root, slice } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([{ state: "done", result: { ...result(false, []), reason: "no checkout for abc123" } }]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    const problems = await factoryVerifyStep(root, slice(), "abc123", { driver });
    assert.match(list(problems)![0]!, /^Verify couldn't run: no checkout for abc123/);
    assert.deepEqual(calls.finished, ["job-1"]);
  });

  test("a command killed by the time limit is a setup failure naming it, and records timed out", async () => {
    // Arrange
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    const timedOut: VerifyState = { state: "done", result: { ...result(false, [row("npm run typecheck", null)]), reason: "timed out after 20 min" } };
    const { driver } = fakeDriver([timedOut]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    const step = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert
    assert.ok(step !== null && !Array.isArray(step));
    assert.match(step.setup, /npm run typecheck/);
    assert.match(step.setup, /20 min/);
    assert.equal(fields().verify_result, "timed out");
  });

  test("a command that exits 2 is still a problem list", async () => {
    // Arrange
    const { root, slice } = factory({ pipeline: PIPELINE });
    const { driver } = fakeDriver([done(false, [row("npm run typecheck", 2, "TS2322")])]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    const step = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert
    assert.ok(Array.isArray(step));
    assert.match(step[0]!, /`npm run typecheck` failed \(exit 2\)/);
  });

  test("a timeout still writes the run's log for whoever checks the host", async () => {
    // Arrange
    const { root, slice, dir } = factory({ pipeline: PIPELINE });
    const timedOut: VerifyState = { state: "done", result: { ...result(false, [row("npm run typecheck", null)]), reason: "timed out after 20 min" } };
    const { driver } = fakeDriver([timedOut]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert
    const log = JSON.parse(readFileSync(join(dir, "logs", "verify-gate.json"), "utf8"));
    assert.equal(log.reason, "timed out after 20 min");
  });

  test("a lint failure beside a timed-out command is a problem list, not a setup hold", async () => {
    // Arrange: lint exited 1, then a later command timed out
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    const mixed = done(false, [row("node lint.js", 1, "a.js: bad", { kind: "lint", lintFiles: 1 }), row("node check.js", null)]);
    const { driver } = fakeDriver([mixed]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    const step = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert: the real failure goes back to the builder
    assert.ok(Array.isArray(step));
    assert.match(step[0]!, /`node lint\.js` failed/);
    assert.equal(fields().verify_result, "fail");
  });

  test("a lost runner restarts once; a second lost run becomes a problem", async () => {
    // Arrange
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    const { driver, calls } = fakeDriver([{ state: "lost" }]);
    await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Act
    const retry = await factoryVerifyStep(root, slice(), "abc123", { driver });
    const second = await factoryVerifyStep(root, slice(), "abc123", { driver });
    // Assert: one restart (two starts in all), then the problem, with the job cleared
    assert.equal(retry, null);
    assert.equal(calls.started.length, 2);
    assert.match(list(second)![0]!, /Verify could not finish/);
    assert.equal(fields().verify_job, undefined);
  });

  test("a queued start answers waiting and asks again on the next tick", async () => {
    const { root, slice, fields } = factory({ pipeline: PIPELINE });
    let attempts = 0;
    const driver: VerifyDriver = { ...never, start: async () => (++attempts === 1 ? { queued: true } : { jobId: "job-q" }) };
    assert.equal(await factoryVerifyStep(root, slice(), "abc123", { driver }), null);
    assert.equal(fields().verify_job, undefined);
    assert.equal(await factoryVerifyStep(root, slice(), "abc123", { driver }), null);
    assert.equal(fields().verify_job, "job-q");
  });
});

// Writes a policy for the factory at `root` (and its worktree) with `rule` beside the match, and returns its home.
function policy(root: string, rule: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "factory-verify-home-"));
  roots.push(home);
  const match = [root, join(root, "*")].map((path) => path.replace(/\\/g, "/").toLowerCase());
  put(join(home, ".orchestrator", "guardrails.json"), JSON.stringify({ repos: [{ match, ...rule }] }));
  return home;
}

describe("factoryVerifyStep under a policy", () => {
  test("a denied verify command throws GuardrailRefusal before anything starts", async () => {
    // Arrange: the policy denies the repo's test command
    const { root, slice } = factory({ pipeline: PIPELINE });
    const home = policy(root, { deniedCommands: ["node check.js"] });
    // Act + Assert: refused, and `never` proves no run started
    await assert.rejects(factoryVerifyStep(root, slice(), "abc123", { driver: never, home }), (error: unknown) => error instanceof GuardrailRefusal && error.violation.rule === "deniedCommands");
  });

  test("a policy that denies nothing here lets the run start", async () => {
    const { root, slice } = factory({ pipeline: PIPELINE });
    const home = policy(root, { deniedCommands: ["rm *"] });
    const { driver, calls } = fakeDriver([{ state: "running" }]);
    assert.equal(await factoryVerifyStep(root, slice(), "abc123", { driver, home }), null);
    assert.equal(calls.started.length, 1);
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

describe("runBuildGate with a verify port", () => {
  // The factory with its worktree made a git repo (so the slice has a head).
  function gated(options: Parameters<typeof factory>[0] = { pipeline: PIPELINE }) {
    const fx = factory(options);
    git(fx.worktree, "init", "-q");
    git(fx.worktree, "config", "user.email", "t@example.com");
    git(fx.worktree, "config", "user.name", "t");
    writeFileSync(join(fx.worktree, "a.txt"), "a\n");
    git(fx.worktree, "add", "a.txt");
    git(fx.worktree, "commit", "-q", "-m", "a");
    return fx;
  }
  const tick = (over: Partial<TickPaseo>): TickPaseo => ({ steer: async () => undefined, ...over }) as TickPaseo;

  test("runs verify only after the build gate came back empty", async () => {
    // Arrange: a build gate with a problem, and a driver that fails the test if it is started
    const { root, slice } = gated();
    const ports = tick({ buildGate: async () => ["format check failed"], verify: never });
    // Act + Assert: the build gate's problem is returned and verify never starts
    assert.deepEqual(await runBuildGate(root, slice(), ports), ["format check failed"]);
  });

  test("answers waiting while the run is going, without running the build gate again", async () => {
    // Arrange
    const { root, slice } = gated();
    const { driver } = fakeDriver([{ state: "running" }]);
    let gates = 0;
    const ports = tick({ buildGate: async () => {
        gates++;
        return [];
      }, verify: driver });
    // Act: the first tick starts the run, the second polls it
    const first = await runBuildGate(root, slice(), ports);
    const second = await runBuildGate(root, slice(), ports);
    // Assert: waiting both times, and the build gate ran only once
    assert.deepEqual(first, { kind: "waiting", slice: "s1", why: "verify running" });
    assert.deepEqual(second, { kind: "waiting", slice: "s1", why: "verify running" });
    assert.equal(gates, 1);
  });

  test("a finished failing run comes back as the build gate's problems", async () => {
    const { root, slice } = gated();
    const { driver } = fakeDriver([done(false, [row("node check.js", 1, "boom")])]);
    const ports = tick({ buildGate: async () => [], verify: driver });
    await runBuildGate(root, slice(), ports);
    const gate = await runBuildGate(root, slice(), ports);
    assert.ok(Array.isArray(gate));
    assert.match(gate[0]!, /`node check\.js` failed \(exit 1\):\nboom/);
  });

  test("a timed-out command holds the slice as setup with no round spent; exit 2 is a problem list with no hold", async () => {
    // Arrange
    const steers: string[] = [];
    const timedOut: VerifyState = { state: "done", result: { ...result(false, [row("npm run typecheck", null)]), reason: "timed out after 20 min" } };
    const a = gated({ mission: "round_cap: 3", pipeline: PIPELINE });
    const ta = tick({ buildGate: async () => [], verify: fakeDriver([timedOut]).driver, steer: async (line) => void steers.push(line) });
    await runBuildGate(a.root, a.slice(), ta);
    // Act
    const held = await runBuildGate(a.root, a.slice(), ta);
    // Assert
    assert.ok(!Array.isArray(held));
    assert.equal(a.fields().stuck_reason, "setup");
    assert.equal(a.fields().hold, "stuck");
    assert.match(steers.join("\n"), /npm run typecheck/);
    // Act + Assert: exit 2 on a fresh slice is problems, no hold
    const b = gated({ mission: "round_cap: 3", pipeline: PIPELINE });
    const tb = tick({ buildGate: async () => [], verify: fakeDriver([done(false, [row("npm run typecheck", 2, "TS2322")])]).driver });
    await runBuildGate(b.root, b.slice(), tb);
    assert.ok(Array.isArray(await runBuildGate(b.root, b.slice(), tb)));
    assert.equal(b.fields().stuck_reason, undefined);
    assert.equal(b.fields().hold, undefined);
  });

  test("without stuck caps a verify timeout is one problem line and no hold", async () => {
    // Arrange: a mission with the caps switched off
    const { root, slice, fields } = gated({ mission: "round_cap: off", pipeline: PIPELINE });
    const timedOut: VerifyState = { state: "done", result: { ...result(false, [row("npm run typecheck", null)]), reason: "timed out after 20 min" } };
    const ports = tick({ buildGate: async () => [], verify: fakeDriver([timedOut]).driver });
    await runBuildGate(root, slice(), ports);
    // Act
    const gate = await runBuildGate(root, slice(), ports);
    // Assert
    assert.ok(Array.isArray(gate));
    assert.match(gate[0]!, /npm run typecheck/);
    assert.equal(fields().hold, undefined);
  });

  test("a denied verify command blocks the slice as a guardrail", async () => {
    // Arrange
    const { root, slice, fields } = gated();
    const home = policy(root, { deniedCommands: ["node check.js"] });
    const steers: string[] = [];
    const ports = tick({ buildGate: async () => [], verify: never, steer: async (line) => void steers.push(line), guardrails: { home, alert: async () => undefined } });
    // Act
    const result = await runBuildGate(root, slice(), ports);
    // Assert
    assert.ok(!Array.isArray(result));
    assert.match(result.kind === "waiting" ? result.why : "", /^Guardrail deniedCommands/);
    assert.equal(fields().ready, "blocked");
  });

  test("with no verify port the gate is the build gate alone", async () => {
    const { root, slice } = gated();
    assert.deepEqual(await runBuildGate(root, slice(), tick({ buildGate: async () => [] })), []);
  });
});
