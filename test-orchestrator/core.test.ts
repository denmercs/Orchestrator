import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { createOrchestrator, defaultAdapters } from "./core.ts";
import { env, orchestrator, replay, root, secret, shopOrchestrator, shopRoot, tempDir } from "./fixtures/replay.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { RunRequest, RunnerAdapter } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";
import type { VitestProcess } from "./vitest.ts";

test("testChanges on the recorded Vitest run returns one failure per failing test with file, line, name, expected and actual, and no passing test", async () => {
  // Act: run "all unit tests" over the replayed report (3 pass, 3 fail).
  const summary = await orchestrator().testChanges();

  // Assert: exactly the failing tests, each with where it failed.
  assert.equal(summary.total, 6);
  assert.equal(summary.failed, 3);
  assert.deepEqual(
    summary.failures.map(({ file, line, name }) => ({ file, line, name })),
    [
      { file: "cart.spec.js", line: 14, name: "cart applies a ten percent discount" },
      { file: "cart.spec.js", line: 18, name: "cart a one item cart totals that item" },
      { file: "cart.spec.js", line: 22, name: "cart sends the api token" },
    ],
  );
  // Assert: what each assertion compared (the colour codes around the second message do not leak in).
  assert.deepEqual(
    summary.failures.slice(0, 2).map(({ expected, actual }) => ({ expected, actual })),
    [
      { expected: "180", actual: "+0" },
      { expected: "2", actual: "1" },
    ],
  );
  // Assert: a Bearer value is treated as a credential on purpose, so even the harmless expected one reads redacted.
  assert.deepEqual(
    { expected: summary.failures[2].expected, actual: summary.failures[2].actual },
    { expected: "'[redacted]'", actual: "'[redacted]'" },
  );
  // Assert: a passing test never shows up as a failure.
  assert.ok(!summary.failures.some((failure) => /totals line items|empty cart|free items/.test(failure.name)));
});

test("summary.text has a header and one FAIL block per failing test with file:line, name and expected/actual", async () => {
  // Act: run the replayed report.
  const summary = await orchestrator().testChanges();
  const lines = summary.text.split("\n");

  // Assert: header names the test count and a duration in seconds.
  assert.match(lines[0], /^Ran 6\/6 tests · 0 changed functions · \d+(\.\d+)?s$/);
  // Assert: each failing test gets a FAIL line with where it failed, then what was compared.
  const [first, second] = summary.failures;
  assert.ok(lines.includes(`FAIL  cart.spec.js:14 cart applies a ten percent discount [${first.id}]`));
  assert.equal(lines[lines.indexOf(`FAIL  cart.spec.js:14 cart applies a ten percent discount [${first.id}]`) + 1], "      expected 180, got +0");
  assert.ok(lines.includes(`FAIL  cart.spec.js:18 cart a one item cart totals that item [${second.id}]`));
  assert.equal(lines[lines.indexOf(`FAIL  cart.spec.js:18 cart a one item cart totals that item [${second.id}]`) + 1], "      expected 2, got 1");
  assert.equal(lines.filter((line) => line.startsWith("FAIL  ")).length, 3);
  // Assert: the count of failures closes the text.
  assert.equal(lines.at(-1), "Failed: 3");
});

test("no ANSI code, no passing test name and no framework stack frame anywhere in the Summary", async () => {
  // Act: run the replayed report, which has a coloured message and framework frames under every failure.
  const summary = await orchestrator().testChanges();
  // Assert against everything the Summary holds: text and every string field (JSON escapes ESC as \u001b).
  const everything = JSON.stringify(summary);

  assert.ok(summary.failed > 0, "the run has failures, so there is output to check");
  assert.ok(!/\\u001b|\[\d+m/.test(everything), "no ANSI escape");
  assert.ok(!/totals line items|empty cart|free items/.test(everything), "no passing test name");
  assert.ok(!/node_modules|node:internal|@vitest|vitest\/dist|\s+at\s/.test(everything), "no framework stack frame");
  // Positive side: the coloured message still yields its readable parts.
  assert.ok(summary.text.includes("expected 2, got 1"));
});

test("a coloured failure message that is not a comparison leaves no ANSI code in the Summary", async () => {
  // Arrange: replay the report with the first failure turned into a coloured non-comparison error.
  const coloured = async () => ({
    report: (await replay()).report.replace("expected +0 to be 180 // Object.is equality", String.raw`\u001b[31mcart exploded\u001b[0m`),
  });
  const run = createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: coloured })], env });

  // Act
  const summary = await run.testChanges();
  const everything = JSON.stringify(summary);

  // Assert: the words survive, the colour does not, and no stack frame follows them.
  assert.ok(summary.text.includes("cart exploded"));
  assert.ok(!/\\u001b|\[\d+m/.test(everything));
  assert.ok(!/node_modules|node:internal|@vitest|vitest\/dist/.test(everything));
});

test("a secret from the env and the token recorded in a failure message never appear in the Summary, text or fields", async () => {
  // Arrange: the recording leaks `Bearer tok_live_9f3a7c21`; also plant a second env secret in another failure message.
  const planted = "hunter2-planted-value";
  const leaky = async () => ({ report: (await replay()).report.replace("expected 1 to be 2", `expected '${planted}' to be 2`) });
  const run = createOrchestrator({
    root,
    dataDir: tempDir(),
    adapters: [vitestAdapter({ spawn: leaky })],
    env: { FIXTURE_API_TOKEN: secret, DEPLOY_PASSWORD: planted, HOME_DIR: "not-a-secret-name" },
  });

  // Act
  const summary = await run.testChanges();
  const everything = JSON.stringify(summary);

  // Assert: the planted env secret and the recorded token are gone from text and from every field.
  assert.ok(summary.failed > 0, "there are failures, so the messages were rendered");
  for (const value of [planted, secret]) {
    assert.ok(!everything.includes(value), `${value} leaked into the Summary`);
    assert.ok(!summary.text.includes(value), `${value} leaked into summary.text`);
  }
  // Assert: they are replaced, not dropped, and the rest of the failure stays readable.
  assert.ok(summary.text.includes("[redacted]"));
  assert.ok(summary.failures.some((failure) => failure.actual.includes("[redacted]")));
  assert.ok(summary.text.includes("expected 180, got +0"));
});

test("a Bearer token and a known token shape are redacted even when no env var holds them", async () => {
  // Arrange: no secrets in the env; the recording still carries a Bearer token, and another message gets a GitHub token.
  const ghp = "ghp_" + "a1B2c3D4e5F6g7H8i9J0";
  const leaky = async () => ({ report: (await replay()).report.replace("expected 1 to be 2", `expected '${ghp}' to be 2`) });
  const run = createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: leaky })], env: {} });

  // Act
  const summary = await run.testChanges();
  const everything = JSON.stringify(summary);

  // Assert: neither the recorded token nor the GitHub token survives; the Bearer word may remain as a label.
  assert.ok(!everything.includes(secret), "recorded token leaked");
  assert.ok(!everything.includes(ghp), "ghp_ token leaked");
  assert.ok(summary.text.includes("[redacted]"));
});

test("a short env value and a non-secret env name are not redacted", async () => {
  // Arrange: a 3-char value under a secret-looking name, and a long value under a harmless name.
  const run = createOrchestrator({
    root,
    dataDir: tempDir(),
    adapters: [vitestAdapter({ spawn: replay })],
    env: { API_KEY: "180", PROJECT_NAME: "cart" },
  });

  // Act
  const summary = await run.testChanges();

  // Assert: "180" (too short) and "cart" (harmless name) stay readable.
  assert.ok(summary.text.includes("expected 180, got +0"));
  assert.ok(summary.text.includes("cart applies a ten percent discount"));
});

// A real, empty directory: no vitest config, no package.json. Removed after the test.
async function withEmptyRepo(body: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "testorch-empty-"));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failing run resolves with a Summary and does not throw", async () => {
  // Act: the replayed run has 3 failing tests, as when vitest exits non-zero.
  const summary = await orchestrator().testChanges();

  // Assert: failures are data, not an error.
  assert.equal(summary.failed, 3);
  assert.equal(summary.failures.length, 3);
});

test("a root that does not exist makes testChanges reject with OrchestratorConfigError", async () => {
  // Arrange: a path nothing lives at, with the default adapters.
  const missing = join(tmpdir(), "testorch-no-such-root", String(Date.now()));

  // Act + Assert: a config error, not a raw filesystem error.
  await assert.rejects(createOrchestrator({ root: missing, dataDir: tempDir(), env }).testChanges(), OrchestratorConfigError);
});

test("a repo no adapter detects makes testChanges reject with OrchestratorConfigError", async () => {
  await withEmptyRepo(async (dir) => {
    // Arrange: a real directory with no vitest config and no package.json, default adapters.
    // Act + Assert: nothing can run the tests, so say so instead of reporting "0 tests".
    await assert.rejects(createOrchestrator({ root: dir, dataDir: tempDir(), env }).testChanges(), OrchestratorConfigError);
  });
});

test("a run whose spawn yields no report makes testChanges reject with OrchestratorConfigError", async () => {
  // Arrange: vitest "ran" but left no report text, or its spawn failed outright.
  const noReport = async () => ({ report: "" });
  const cannotSpawn = async () => {
    throw Object.assign(new Error("ENOENT: no such file, open report.json"), { code: "ENOENT" });
  };

  for (const spawn of [noReport, cannotSpawn]) {
    // Act + Assert: both are config errors; a run with failures (above) is not.
    await assert.rejects(
      createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn })], env }).testChanges(),
      OrchestratorConfigError,
    );
  }
});

test("explain returns the scrubbed, ANSI-free FailureDetail of a failure from the last run, with only the repo's own stack frames", async () => {
  // Arrange: run once so there is a last run; the recording has a coloured message, a token and framework frames.
  const run = orchestrator();
  const summary = await run.testChanges();

  // Act: ask about the second and third failures by id.
  const second = await run.explain(summary.failures[1].id);
  const third = await run.explain(summary.failures[2].id);

  // Assert: it is that failure, with the summary fields plus the full message and stack.
  assert.ok("message" in second && "stack" in second, "a FailureDetail, not an unknown result");
  assert.ok("message" in third && "stack" in third, "a FailureDetail, not an unknown result");
  assert.deepEqual({ ...second, message: undefined, stack: undefined }, { ...summary.failures[1], message: undefined, stack: undefined });
  assert.ok(second.message.includes("one item: expected 1 to be 2"), "the full message, colour words kept");
  // Assert: no ANSI, no secret.
  assert.ok(!/\\u001b|\[\d+m/.test(JSON.stringify(second)), "no ANSI escape");
  assert.ok(!JSON.stringify(third).includes(secret), "token scrubbed from message and stack");
  assert.ok(third.message.includes("[redacted]"));
  // Assert: the test's own frame is kept, framework and runtime frames are dropped.
  assert.ok(second.stack.some((frame) => frame.includes("cart.spec.js:18:62")), "own frame kept");
  assert.ok(second.stack.length > 0 && !second.stack.some((frame) => /node_modules|node:internal/.test(frame)), "no framework frame");
});

test("flakeCheck and coverageFor return status unknown with a reason and do not throw", async () => {
  // Arrange: after a run, so a known id exists.
  const run = orchestrator();
  await run.testChanges();

  // Act + Assert: unknown with a reason for a real id, an unknown id and a file; never a guess.
  for (const result of [await run.flakeCheck("f1"), await run.flakeCheck("nope"), await run.coverageFor("cart.js")]) {
    assert.equal(result.status, "unknown");
    assert.ok(result.reason.length > 0);
  }
});

test("the header's duration is the run's wall time from the report, not the sum of the tests' durations", async () => {
  // Act: the recording started at 1796601062555 and its last file ended at 1796601063352.364, while the six tests sum to about 12ms.
  const summary = await orchestrator().testChanges();

  // Assert: 797ms of wall time shows in the field and the header.
  assert.equal(Math.round(summary.durationMs), 797);
  assert.equal(summary.text.split("\n")[0], "Ran 6/6 tests · 0 changed functions · 0.80s");
});

test("a report without timing falls back to the sum of the tests' durations", async () => {
  // Arrange: drop the run's start time from the recording.
  const untimed = async () => ({ report: (await replay()).report.replace(/"startTime": 1796601062555,/, "") });

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: untimed })], env }).testChanges();

  // Assert: about 12ms, the per-test sum, not the 797ms wall time.
  assert.ok(summary.durationMs > 0 && summary.durationMs < 100);
});

test("an unexpected error from an adapter leaves the core as a scrubbed OrchestratorConfigError", async () => {
  // Arrange: detect fails with a raw filesystem-style error whose message holds a secret; and a run that does the same.
  const leaky = (where: "detect" | "run"): RunnerAdapter => ({
    name: "leaky",
    layer: "unit",
    detect: async () => {
      if (where === "detect") throw new Error(`EACCES: permission denied, scandir '/repo/${secret}'`);
      return true;
    },
    run: async () => {
      throw new Error(`adapter bug near ${secret}`);
    },
  });

  for (const where of ["detect", "run"] as const) {
    // Act
    const error = await createOrchestrator({ root, dataDir: tempDir(), adapters: [leaky(where)], env }).testChanges().catch((e: unknown) => e);

    // Assert: a config error, with the problem named and the secret redacted.
    assert.ok(error instanceof OrchestratorConfigError, `${where}: wrapped`);
    assert.ok(!error.message.includes(secret), `${where}: secret leaked`);
    assert.ok(error.message.includes("[redacted]"));
  }
});

// A -U0 diff against the fixture's cart.js: applyDiscount is lines 5-7, shippingFee 17-19.
const diffAt = (hunk: string) => async () => ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", hunk, ""].join(String.fromCharCode(10));
const inApplyDiscount = diffAt("@@ -6 +6 @@");
const inShippingFee = diffAt("@@ -18 +18 @@");

// An orchestrator over the replay that records each request the adapter gets.
function spied(dataDir: string, diff?: (root: string, base?: string) => Promise<string>) {
  const requests: RunRequest[] = [];
  const spawn = async (request: RunRequest) => {
    requests.push(request);
    const replayed = await replay(request);
    if (!request.tests.length) return replayed;
    // Like Vitest, keep only the tests the file:line filters name.
    const wanted = request.tests.map((t) => t.split(":"));
    const report = JSON.parse(replayed.report);
    for (const file of report.testResults) {
      const name = String(file.name).replaceAll("\\", "/").split("/").at(-1);
      file.assertionResults = file.assertionResults.filter((a: { location: { line: number } }) =>
        wanted.some(([f, line]) => f === name && (line === undefined || Number(line) === a.location.line)),
      );
    }
    return { ...replayed, report: JSON.stringify(report) };
  };
  return { requests, run: createOrchestrator({ root, dataDir, diff, adapters: [vitestAdapter({ spawn })], env }) };
}

test("with no test map the first run runs everything, says so, and saves the map", async () => {
  // Arrange
  const dataDir = tempDir();
  // Act
  const summary = await spied(dataDir).run.testChanges();

  // Assert: a full run, announced, with the map written to the data dir.
  assert.equal(summary.text.split("\n")[2], "No test map yet: ran all tests to build it.");
  assert.ok(summary.text.startsWith("Ran 6/6 tests"));
  assert.ok(existsSync(join(dataDir, "test-map.json")));
});

test("with a map, a diff inside one function runs only the tests that execute it", async () => {
  // Arrange: build the map, then change only applyDiscount.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, inApplyDiscount);

  // Act
  const summary = await second.run.testChanges();

  // Assert: the adapter got just that test's file:line, and the header counts 1 of 6 and 1 changed function.
  assert.deepEqual(second.requests.map((r) => r.tests), [["cart.spec.js:13"]]);
  assert.ok(summary.text.split("\n")[0].startsWith("Ran 1/6 tests · 1 changed functions · "));
  assert.ok(!summary.text.includes("No test map yet"));
});

test("a changed function no test executes prints an UNCOVERED line, runs nothing and does not change the exit status", async () => {
  // Arrange
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, inShippingFee);

  // Act
  const summary = await second.run.testChanges();
  const lines = summary.text.split("\n");

  // Assert: the line names the range, nothing ran, and there are no failures.
  assert.ok(lines.includes("UNCOVERED cart.js:17-19 shippingFee (no test executes this)"));
  assert.ok(lines[0].startsWith("Ran 0/6 tests · 1 changed functions · "));
  assert.equal(second.requests.length, 0);
  assert.equal(summary.failed, 0);
  assert.equal(lines.at(-1), "Failed: 0");
});

test("a corrupt map never selects: it runs everything and says why", async () => {
  // Arrange: a map file that is not JSON, and a diff that would otherwise select one test.
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "test-map.json"), "{ not json");
  const spy = spied(dataDir, inApplyDiscount);

  // Act
  const summary = await spy.run.testChanges();

  // Assert: all tests ran and the reason is in the text.
  assert.deepEqual(spy.requests.map((r) => r.tests), [[]]);
  assert.ok(summary.text.startsWith("Ran 6/6 tests"));
  assert.ok(summary.text.includes("No test map yet") && summary.text.includes("corrupt"));
});

test("explicit tests override selection", async () => {
  // Arrange: a map exists and the diff would select applyDiscount's test.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, inApplyDiscount);

  const before = readFileSync(join(dataDir, "test-map.json"), "utf8");

  // Act
  await second.run.testChanges({ tests: ["cart.spec.js:5"] });

  // Assert: only the named test was requested, with no coverage collected, and the map was left as it was.
  assert.deepEqual(second.requests.map((r) => r.tests), [["cart.spec.js:5"]]);
  assert.equal(second.requests[0].coverage, false);
  assert.equal(readFileSync(join(dataDir, "test-map.json"), "utf8"), before);
});

// A copy of the fixture app's sources in a temp folder, so a test can edit them; the replayed report is repointed at it.
async function withFixtureCopy(body: (dir: string, spy: (dataDir: string, diff?: (root: string, base?: string) => Promise<string>) => ReturnType<typeof spied>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "testorch-copy-"));
  try {
    for (const file of ["cart.js", "cart.spec.js", "package.json", "vitest.config.js"]) copyFileSync(join(root, file), join(dir, file));
    const spy = (dataDir: string, diff?: (root: string, base?: string) => Promise<string>) => {
      const requests: RunRequest[] = [];
      const spawn = async (request: RunRequest) => {
        requests.push(request);
        const replayed = await replay(request);
        return { ...replayed, report: replayed.report.replaceAll(root.replaceAll("\\", "/"), dir.replaceAll("\\", "/")) };
      };
      return { requests, run: createOrchestrator({ root: dir, dataDir, diff, adapters: [vitestAdapter({ spawn })], env }) };
    };
    await body(dir, spy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a new function no test calls is reported UNCOVERED with the lines it has now, not stale or zero lines", async () => {
  await withFixtureCopy(async (dir, spy) => {
    // Arrange: build the map, then append a three-line function at cart.js line 20.
    const dataDir = tempDir();
    await spy(dataDir).run.testChanges();
    writeFileSync(join(dir, "cart.js"), readFileSync(join(dir, "cart.js"), "utf8") + "export function giftWrap(item) {\n  return { item, wrapped: true };\n}\n");
    const second = spy(dataDir, diffAt("@@ -19,0 +20,3 @@"));

    // Act
    const summary = await second.run.testChanges();

    // Assert: lines 20-22 hold the new function, and nothing ran.
    assert.ok(summary.text.split("\n").includes("UNCOVERED cart.js:20-22 giftWrap (no test executes this)"));
    assert.equal(second.requests.length, 0);
  });
});

test("an edit that moves a spec's tests runs the whole spec file, so moved and new tests run", async () => {
  // Arrange: build the map, then change cart.spec.js.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, async () => ["diff --git a/cart.spec.js b/cart.spec.js", "--- a/cart.spec.js", "+++ b/cart.spec.js", "@@ -4,0 +5,3 @@", ""].join("\n"));

  // Act
  const summary = await second.run.testChanges();

  // Assert: the runner got the bare file, not stale file:line filters, and all six of its tests ran.
  assert.deepEqual(second.requests.map((r) => r.tests), [["cart.spec.js"]]);
  assert.ok(summary.text.startsWith("Ran 6/6 tests"));
});

test("a deleted source file selects every test that ran it instead of running nothing", async () => {
  // Arrange: build the map, then delete cart.js.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, async () => ["diff --git a/cart.js b/cart.js", "deleted file mode 100644", "--- a/cart.js", "+++ /dev/null", "@@ -1,19 +0,0 @@", ""].join("\n"));

  // Act
  const summary = await second.run.testChanges();

  // Assert: tests ran, and they are the ones that executed cart.js functions.
  assert.ok(second.requests[0].tests.includes("cart.spec.js:13"));
  assert.ok(!summary.text.startsWith("Ran 0/"));
  assert.ok(summary.text.includes("1 changed functions"));
});

test("a deleted spec's tests leave the map and are never handed to the runner, even beside a change to a function they ran", async () => {
  // Arrange: build the map, then delete cart.spec.js and edit applyDiscount in one diff.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const gone = ["diff --git a/cart.spec.js b/cart.spec.js", "deleted file mode 100644", "--- a/cart.spec.js", "+++ /dev/null", "@@ -1,20 +0,0 @@"];
  const edit = ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", "@@ -6 +6 @@", ""];
  const second = spied(dataDir, async () => [...gone, ...edit].join("\n"));

  // Act
  const summary = await second.run.testChanges();

  // Assert: nothing was run (a line filter on the missing file would error), and the map no longer holds its tests.
  assert.equal(second.requests.length, 0);
  assert.ok(summary.text.startsWith("Ran 0/0 tests"));
  const saved = JSON.parse(readFileSync(join(dataDir, "test-map.json"), "utf8"));
  assert.deepEqual(Object.keys(saved.tests), []);
});

test("a changed code file that cannot be read still counts as a module change and is not dropped", async () => {
  // Arrange: a diff for a file that is not on disk.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const second = spied(dataDir, async () => ["diff --git a/ghost.js b/ghost.js", "--- a/ghost.js", "+++ b/ghost.js", "@@ -1,3 +1,3 @@", ""].join("\n"));

  // Act
  const summary = await second.run.testChanges();

  // Assert
  assert.ok(summary.text.split("\n").includes("UNCOVERED ghost.js:1-3 <module> (no test executes this)"));
});

test("the core hands resolved controls to the adapter, a request seed overrides the default, and the Summary records them", async () => {
  // Arrange: a spy adapter that captures the request it gets and runs nothing.
  const seen: RunRequest[] = [];
  const spy: RunnerAdapter = {
    name: "spy",
    layer: "unit",
    detect: async () => true,
    run: async (request) => (seen.push(request), { results: [] }),
  };
  const core = createOrchestrator({ root, dataDir: tempDir(), adapters: [spy], env });

  // Act: one default run, one with a seed.
  const defaults = await core.testChanges();
  const seeded = await core.testChanges({ controls: { seed: 42 } });

  // Assert: the adapter sees the resolved controls (the core applies nothing itself).
  assert.deepEqual(seen[0].controls, defaultControls);
  assert.equal(seen[1].controls.seed, 42);
  // Assert: the record lists the pinned values, with the Pinned line right after the header.
  assert.deepEqual(seeded.controls, seen[1].controls);
  assert.equal(defaults.text.split("\n")[1], "Pinned: seed 1 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US");
  assert.equal(seeded.text.split("\n")[1], "Pinned: seed 42 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US");
});

test("a bad seed or time zone rejects with OrchestratorConfigError before any adapter runs", async () => {
  // Arrange: a spy adapter that would record a run.
  let ran = false;
  const spy: RunnerAdapter = { name: "spy", layer: "unit", detect: async () => true, run: async () => ((ran = true), { results: [] }) };
  const core = createOrchestrator({ root, dataDir: tempDir(), adapters: [spy], env });

  // Act + Assert: each bad control is a config error, and nothing ran.
  await assert.rejects(core.testChanges({ controls: { seed: -1 } }), OrchestratorConfigError);
  await assert.rejects(core.testChanges({ controls: { timeZone: "Mars/Base" } }), OrchestratorConfigError);
  assert.equal(ran, false);
});

test("the vitest adapter spawns Vitest with the setup file, seed, TESTORCH_CONTROLS and TZ", async () => {
  // Arrange: a spy process that records what would be spawned and writes the recorded report where Vitest would.
  const spawned: { args: string[]; env: RunRequest["env"]; cwd: string; config: string }[] = [];
  const spawnProcess: VitestProcess = async (args, { cwd, env }) => {
    const configFile = args.find((arg) => arg.startsWith("--config="))?.slice("--config=".length) ?? "";
    spawned.push({ args, env, cwd, config: readFileSync(configFile, "utf8") });
    writeFileSync(args.find((arg) => arg.startsWith("--outputFile="))?.slice("--outputFile=".length) ?? "", (await replay()).report);
  };
  const core = createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawnProcess })], env });

  // Act: a run with a seed and a zone.
  const summary = await core.testChanges({ controls: { seed: 42, timeZone: "Asia/Tokyo" } });

  // Assert: the report the process wrote comes back as the summary.
  assert.equal(summary.total, 6);
  // Assert: what was actually spawned carries the controls (the core applied nothing itself).
  const [{ args, env: childEnv, cwd, config }] = spawned;
  assert.equal(cwd, root);
  assert.ok(args.includes("--sequence.seed=42"));
  assert.match(config, /test-orchestrator\/vitest-setup\.ts/);
  assert.deepEqual(JSON.parse(childEnv.TESTORCH_CONTROLS ?? ""), summary.controls);
  assert.equal(childEnv.TZ, "Asia/Tokyo");
  assert.equal(childEnv.FIXTURE_API_TOKEN, secret);
});

test("the same failures keep their ids across two fresh orchestrators, and a changed assertion changes only its own id", async () => {
  // Act: two separate runs over the same recording, then one where the first failure compared different values.
  const one = await orchestrator().testChanges();
  const two = await orchestrator().testChanges();
  const edited = async () => ({ report: (await replay()).report.replace("expected +0 to be 180", "expected 1 to be 3") });
  const three = await createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: edited })], env }).testChanges();

  // Assert: identical ids across runs.
  assert.deepEqual(two.failures.map((f) => f.id), one.failures.map((f) => f.id));
  // Assert: the edited failure has a new id, the other two are unchanged.
  assert.notEqual(three.failures[0].id, one.failures[0].id);
  assert.deepEqual(three.failures.slice(1).map((f) => f.id), one.failures.slice(1).map((f) => f.id));
  // Assert: each FAIL line ends with its id, so the text alone is enough to call explain.
  for (const failure of three.failures) {
    assert.ok(three.text.split("\n").some((line) => line.startsWith("FAIL  ") && line.endsWith(` [${failure.id}]`)));
  }
});

test("explain's message has no stack frame lines, keeps the readable words, and the own frame stays in stack", async () => {
  // Arrange
  const run = orchestrator();
  const summary = await run.testChanges();

  // Act
  const detail = await run.explain(summary.failures[1].id);

  // Assert: the message is the assertion text only; no framework frame or "at" line anywhere in it.
  assert.ok("message" in detail, "a FailureDetail");
  assert.ok(detail.message.includes("one item: expected 1 to be 2"), "colour words kept");
  assert.ok(!/node_modules|node:internal|@vitest|vitest\/dist|\sat\s/.test(detail.message), "no frame in message");
  assert.ok(!/node_modules|node:internal|@vitest|vitest\/dist/.test(JSON.stringify(detail)), "no framework frame in the detail");
  // Assert: where it failed is still there, in stack.
  assert.ok(detail.stack.some((frame) => frame.includes("cart.spec.js:18:62")));
});

test("explain says 'no such failure' for an id the last run lacks, 'no run yet' before any run, and never echoes a secret id", async () => {
  // Arrange
  const fresh = orchestrator();
  const ran = orchestrator();
  const summary = await ran.testChanges();

  // Assert: a real id on the run that has it is still a detail, not an unknown result.
  assert.ok(!("status" in (await ran.explain(summary.failures[0].id))));
  // Act + Assert: an unknown hex id and the empty id after a run.
  for (const id of ["fdeadbeef", ""]) {
    const result = await ran.explain(id);
    assert.ok("status" in result && result.status === "unknown");
    assert.ok(result.reason.startsWith("no such failure"), result.reason);
  }
  // Assert: before any run, a different reason.
  const before = await fresh.explain("fdeadbeef");
  assert.ok("status" in before && before.reason.startsWith("no run yet"), "no run yet");
  // Assert: a secret passed as the id comes back redacted.
  const leaked = await ran.explain(secret);
  assert.ok("reason" in leaked && !leaked.reason.includes(secret) && leaked.reason.includes("[redacted]"), "id scrubbed");
});

test("testChanges with a tokenBudget gives shorter text with the same FAIL lines", async () => {
  // Arrange: the first failure compares two long objects.
  const longValue = "{ " + "key: 'value', ".repeat(20) + "}";
  const deep = async () => ({ report: (await replay()).report.replace("expected +0 to be 180", `expected ${longValue} to deeply equal ${longValue}x`) });
  // Each run gets its own map dir, so both are full runs of the same recording (a second run on one map would select by diff).
  const run = () => createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: deep })], env });

  // Act
  const plain = await run().testChanges();
  const short = await run().testChanges({ tokenBudget: 40 });

  // Assert: shorter, every failure still listed with its id.
  assert.ok(short.text.length < plain.text.length);
  const failLines = (text: string) => text.split("\n").filter((line) => line.startsWith("FAIL  "));
  assert.equal(failLines(short.text).length, failLines(plain.text).length);
  for (const { id } of short.failures) assert.ok(short.text.includes(`[${id}]`));
});

test("a failure whose message starts with a frame line keeps that first line, so its id is not hashed from an empty line", async () => {
  // Arrange: a report whose only failure message begins with an "at ..." line.
  const report = JSON.parse((await replay()).report);
  const failing = report.testResults.flatMap((file: { assertionResults: { status: string; failureMessages: string[] }[] }) => file.assertionResults).find((t: { status: string }) => t.status === "failed");
  failing.failureMessages = ["    at test (/repo/cart.spec.js:1:1)"];
  const run = createOrchestrator({ root, dataDir: tempDir(), adapters: [vitestAdapter({ spawn: async () => ({ report: JSON.stringify(report) }) })], env });

  // Act
  const summary = await run.testChanges();
  const detail = await run.explain(summary.failures.find((f) => f.actual.includes("at test"))?.id ?? "");

  // Assert: the first line survives as the message.
  assert.ok("message" in detail && detail.message.includes("at test"), "first line kept");
});

// A fake adapter for one layer: it records each request and, like a runner, runs everything or only what the filters name.
function fakeLayer(layer: "unit" | "e2e", spec: { file: string; line: number; name: string; fn: string }) {
  const requests: RunRequest[] = [];
  const adapter: RunnerAdapter = {
    name: `fake-${layer}`,
    layer,
    detect: async () => true,
    run: async (request) => {
      requests.push(request);
      const results = [{ file: spec.file, line: spec.line, name: spec.name, status: "passed" as const, durationMs: 1 }];
      const coverage = request.coverage ? [{ id: `${spec.file} > ${spec.name}`, file: spec.file, line: spec.line, functions: [spec.fn] }] : undefined;
      return { results, coverage, durationMs: 1 };
    },
  };
  return { requests, adapter };
}

test("with a unit and an e2e adapter, each gets only its own layer's filters, and an adapter with none does not run", async () => {
  // Arrange: unit test runs applyDiscount, e2e test runs shippingFee; build the map with a full run first.
  const dataDir = tempDir();
  const build = () => {
    const unit = fakeLayer("unit", { file: "cart.spec.js", line: 13, name: "cart applies a discount", fn: "cart.js#applyDiscount" });
    const e2e = fakeLayer("e2e", { file: "e2e/shop.e2e.js", line: 4, name: "shop shows the shipping fee", fn: "cart.js#shippingFee" });
    return { unit, e2e, with: (diff?: (root: string, base?: string) => Promise<string>) => createOrchestrator({ root, dataDir, diff, adapters: [unit.adapter, e2e.adapter], env }) };
  };
  await build().with().testChanges();
  const map = JSON.parse(readFileSync(join(dataDir, "test-map.json"), "utf8"));

  // Assert: the map stored each test with the layer of the adapter that ran it.
  assert.equal(map.tests["cart.spec.js > cart applies a discount"].layer, "unit");
  assert.equal(map.tests["e2e/shop.e2e.js > shop shows the shipping fee"].layer, "e2e");

  // Act: a diff inside applyDiscount, which only the unit test runs.
  const unitOnly = build();
  const summary = await unitOnly.with(inApplyDiscount).testChanges();

  // Assert: unit got its file:line, the e2e adapter was never run, and the Summary counts just the unit test.
  assert.deepEqual(unitOnly.unit.requests.map((r) => r.tests), [["cart.spec.js:13"]]);
  assert.equal(unitOnly.e2e.requests.length, 0);
  assert.ok(summary.text.startsWith("Ran 1/2 tests"));

  // Act: a diff inside shippingFee, which only the e2e test runs.
  const e2eOnly = build();
  await e2eOnly.with(inShippingFee).testChanges();

  // Assert: the mirror image.
  assert.deepEqual(e2eOnly.e2e.requests.map((r) => r.tests), [["e2e/shop.e2e.js:4"]]);
  assert.equal(e2eOnly.unit.requests.length, 0);

  // Act: explicit tests for a file the map does not know.
  const explicit = build();
  await explicit.with().testChanges({ tests: ["new.spec.js:3"] });

  // Assert: they go to the unit adapter only.
  assert.deepEqual(explicit.unit.requests.map((r) => r.tests), [["new.spec.js:3"]]);
  assert.equal(explicit.e2e.requests.length, 0);

  // Act: an explicit test in a file the map holds as e2e.
  const mappedE2e = build();
  await mappedE2e.with().testChanges({ tests: ["e2e/shop.e2e.js:4"] });

  // Assert: it reaches the e2e adapter only.
  assert.deepEqual(mappedE2e.e2e.requests.map((r) => r.tests), [["e2e/shop.e2e.js:4"]]);
  assert.equal(mappedE2e.unit.requests.length, 0);
});

test("the default adapters are Vitest then Playwright, and both detect a root with both configs", async () => {
  // Act
  const adapters = defaultAdapters();

  // Assert: the shop app has a Vitest config and a Playwright config; the Vitest-only app is not an e2e root.
  assert.deepEqual(adapters.map((a) => [a.name, a.layer]), [["vitest", "unit"], ["playwright", "e2e"]]);
  assert.deepEqual(await Promise.all(adapters.map((a) => a.detect(shopRoot))), [true, true]);
  assert.equal(await adapters[1].detect(root), false);
});

// price.js: formatPrice is lines 2-4 of the shop fixture; a -U0 diff against line 3.
const inFormatPrice = async () => ["diff --git a/price.js b/price.js", "--- a/price.js", "+++ b/price.js", "@@ -3 +3 @@", ""].join(String.fromCharCode(10));

test("across layers, a diff in a function both layers run sends each adapter its own test and links the e2e failure to the unit failure", async () => {
  // Arrange: build the map from both recordings, then change only formatPrice.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const second = shopOrchestrator({ dataDir, diff: inFormatPrice });

  // Act
  const summary = await second.run.testChanges();

  // Assert: Vitest got only the unit file:line and Playwright only the e2e one, and the header counts both of the 9 mapped tests.
  assert.deepEqual(second.vitestRequests.map((r) => r.tests), [["price.spec.js:5"]]);
  assert.deepEqual(second.playwrightRequests.map((r) => r.tests), [["e2e/shop.e2e.js:4"]]);
  assert.ok(summary.text.split("\n")[0].startsWith("Ran 2/9 tests · 1 changed functions · "));
  assert.equal(summary.failed, 2);
  // Assert: one root cause anchored on the unit failure, linking the e2e failure with high confidence via formatPrice.
  const idOf = (file: string) => summary.failures.find((f) => f.file === file)?.id;
  const unitId = idOf("price.spec.js");
  const e2eId = idOf("e2e/shop.e2e.js");
  assert.ok(unitId && e2eId);
  assert.deepEqual(summary.rootCauses, [{ failure: unitId, functions: ["price.js#formatPrice"], links: [{ failure: e2eId, confidence: "high", via: ["price.js#formatPrice"] }] }]);
  // Assert: the text carries the e2e part of the Pinned line.
  assert.match(summary.text, /Pinned: .* · browser chromium · viewport 1280x720 · hosts /);
});
