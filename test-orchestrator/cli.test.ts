import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { runCli } from "./cli.ts";
import { defaultControls } from "./controls.ts";
import { env, fakeCodeHash, fakeGit, orchestrator, root, secret, tempDataDir, tempDir } from "./fixtures/replay.ts";
import { historyStore } from "./history.ts";
import type { RunnerAdapter } from "./types.ts";

// Run the CLI with the given args and collect what it printed.
async function run(argv: string[], run = orchestrator()) {
  const out: string[] = [];
  const code = await runCli(argv, { orchestrator: run, write: (text) => out.push(text) });
  return { code, printed: out.join("") };
}

test("runCli(['test']) prints summary.text and returns 1; a bad command returns 2 with usage", async () => {
  // Arrange: the Summary the same replayed run produces (3 failures).
  const summary = await orchestrator().testChanges();

  // Act
  const tested = await run(["test"]);
  const bad = await run(["bogus"]);
  const none = await run([]);

  // Assert: failures exit 1 and the printed text is exactly summary.text.
  assert.equal(tested.code, 1);
  assert.equal(tested.printed.trimEnd(), summary.text);
  // Assert: a bad command or no command exits 2 and says how to use it, without running tests.
  for (const result of [bad, none]) {
    assert.equal(result.code, 2);
    assert.match(result.printed, /usage: testorch test/i);
    assert.ok(!result.printed.includes("Ran 6/6 tests"));
  }
});

test("runCli(['test']) returns 0 when no test fails", async () => {
  // Arrange: an orchestrator whose run has no failing test.
  const passing = { ...orchestrator(), testChanges: async () => ({ total: 2, passed: 2, failed: 0, durationMs: 5, failures: [], mapTotal: 2, changedFunctions: 0, uncovered: [], rootCauses: [], skipped: [], notTested: [], notRun: [], flaky: [], baseline: { base: "main", commit: null }, controls: defaultControls, text: "Ran 2/2 tests · 0 changed functions · 0.0s" }) };

  // Act
  const result = await run(["test"], passing);

  // Assert: success exits 0 and still prints the summary.
  assert.equal(result.code, 0);
  assert.equal(result.printed.trimEnd(), "Ran 2/2 tests · 0 changed functions · 0.0s");
});

test("runCli(['test']) returns 0 when the only failing test is flaky, and still prints the FLAKY line", async () => {
  // Arrange: one test fails now; history holds a pass of it at the same code hash.
  const failing: RunnerAdapter = {
    name: "one-failure",
    layer: "unit",
    detect: async () => true,
    run: async () => ({ results: [{ file: "cart.spec.js", line: 14, name: "cart discount", status: "failed", durationMs: 1, message: "expected 1 to be 2" }] }),
  };
  const dataDir = tempDataDir();
  historyStore(dataDir).appendRun({ at: "2026-01-01T00:00:00.000Z", kind: "changes", commit: fakeCodeHash, codeHash: fakeCodeHash, base: "main", results: [{ testId: "cart.spec.js > cart discount", status: "passed" }] });
  const flaky = createOrchestrator({ root, adapters: [failing], env, dataDir, git: fakeGit() });

  // Act
  const result = await run(["test"], flaky);

  // Assert: the gate passes, and the flaky test is still named in the text.
  assert.equal(result.code, 0);
  assert.ok(result.printed.includes("FLAKY cart.spec.js > cart discount 1/2 (ignored)"));
});

test("an unusable repo makes runCli return 2 with a scrubbed message", async () => {
  // Arrange: no adapter detects a runner under a root whose name carries a secret.
  const bad = createOrchestrator({ root: `${root}/nope-${secret}`, dataDir: tempDir(), env });

  // Act
  const result = await run(["test"], bad);

  // Assert: exit 2, the problem is named, and the secret is not echoed.
  assert.equal(result.code, 2);
  assert.match(result.printed, /root does not exist/);
  assert.ok(!result.printed.includes(secret));
  assert.ok(result.printed.includes("[redacted]"));
});

test("runCli(['test','--seed','42']) passes the seed to testChanges; a bad --seed exits 2 with usage and runs nothing", async () => {
  // Arrange: an orchestrator that records the request it receives.
  const requests: unknown[] = [];
  const spy = { ...orchestrator(), testChanges: async (request?: unknown) => { requests.push(request); return orchestrator().testChanges(); } };

  // Act
  const spaced = await run(["test", "--seed", "42"], spy);
  const joined = await run(["test", "--seed=7"], spy);
  const bad = [await run(["test", "--seed", "x"], spy), await run(["test", "--seed"], spy), await run(["test", "--nope"], spy)];

  // Assert: both forms reach testChanges with the number.
  assert.deepEqual(requests, [{ controls: { seed: 42 } }, { controls: { seed: 7 } }]);
  assert.equal(spaced.code, 1);
  assert.equal(joined.code, 1);
  // Assert: bad input exits 2 with usage, and no extra run happened.
  for (const result of bad) {
    assert.equal(result.code, 2);
    assert.match(result.printed, /usage: testorch test \[--seed <n>\]/);
  }
  assert.equal(requests.length, 2);
});

test("runCli(['test','--platforms','ios,android']) passes the platforms to testChanges", async () => {
  // Arrange
  const requests: unknown[] = [];
  const spy = { ...orchestrator(), testChanges: async (request?: unknown) => { requests.push(request); return orchestrator().testChanges(); } };

  // Act
  await run(["test", "--platforms", "ios,android"], spy);

  // Assert
  assert.deepEqual(requests, [{ platforms: ["ios", "android"] }]);
});

test("a well-formed but out-of-range --seed exits 2 with the config error and runs nothing", async () => {
  // Arrange: the real orchestrator, whose adapter would record a run.
  let ran = false;
  const adapter = { name: "spy", layer: "unit" as const, detect: async () => true, run: async () => {
    ran = true;
    return { results: [] };
  } };
  const real = createOrchestrator({ root, dataDir: tempDir(), adapters: [adapter], env });

  // Act: 2^32 parses as a number but is past the seed range.
  const result = await run(["test", "--seed", "4294967296"], real);

  // Assert: exit 2, the seed range is named, and no test ran.
  assert.equal(result.code, 2);
  assert.match(result.printed, /seed must be an integer from 0 to 4294967295/);
  assert.equal(ran, false);
});

test("explain, flake-check and coverage print the core's text and exit 0 on an answer, 1 on unknown, 2 on bad usage", async () => {
  // Arrange: one replayed run, so the failure and test ids exist for the same orchestrator.
  const run0 = orchestrator();
  const summary = await run0.testChanges();
  const failure = summary.failures[0];
  const testId = `${failure.file} > ${failure.name}`;
  const detail = await run0.explain(failure.id);
  const flake = await run0.flakeCheck(testId, 2);
  const coverage = await run0.coverageFor("cart.js");

  // Act
  const explained = await run(["explain", failure.id], run0);
  const flakeChecked = await run(["flake-check", testId, "--runs", "2"], run0);
  const covered = await run(["coverage", "cart.js"], run0);
  const unknown = await run(["explain", "nope"], run0);
  const noId = await run(["explain"], run0);
  const badRuns = await run(["flake-check", testId, "--runs", "x"], run0);

  // Assert: answers print the core's text and exit 0.
  assert.equal(explained.code, 0);
  assert.equal(explained.printed.trimEnd(), detail.text);
  assert.equal(flakeChecked.code, 0);
  assert.equal(flakeChecked.printed.trimEnd(), flake.text);
  assert.equal(covered.code, 0);
  assert.equal(covered.printed.trimEnd(), coverage.text);
  // Assert: unknown exits 1 and says so; usage errors exit 2 with the problem named.
  assert.equal(unknown.code, 1);
  assert.match(unknown.printed, /no such failure: nope/);
  assert.equal(noId.code, 2);
  assert.match(noId.printed, /failure_id/);
  assert.equal(badRuns.code, 2);
  assert.match(badRuns.printed, /runs/);
});
