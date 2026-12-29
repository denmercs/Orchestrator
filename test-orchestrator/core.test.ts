// size-ceiling: 1684
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { createOrchestrator, defaultAdapters } from "./core.ts";
import { env, fakeCodeHash, fakeCommit, fakeGit, fakeMergeBase, orchestrator, replay, root, secret, shopOrchestrator, shopRoot, tempDataDir, tempDir } from "./fixtures/replay.ts";
import { historyStore } from "./history.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { GitPort, RunRequest, RunnerAdapter, TestResult } from "./types.ts";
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
  assert.deepEqual({ ...second, message: undefined, stack: undefined, text: undefined }, { ...summary.failures[1], message: undefined, stack: undefined, text: undefined });
  assert.ok(second.message.includes("one item: expected 1 to be 2"), "the full message, colour words kept");
  // Assert: no ANSI, no secret.
  assert.ok(!/\\u001b|\[\d+m/.test(JSON.stringify(second)), "no ANSI escape");
  assert.ok(!JSON.stringify(third).includes(secret), "token scrubbed from message and stack");
  assert.ok(third.message.includes("[redacted]"));
  // Assert: the test's own frame is kept, framework and runtime frames are dropped.
  assert.ok(second.stack.some((frame) => frame.includes("cart.spec.js:18:62")), "own frame kept");
  assert.ok(second.stack.length > 0 && !second.stack.some((frame) => /node_modules|node:internal/.test(frame)), "no framework frame");
});

test("coverageFor returns status unknown with a reason and does not throw", async () => {
  // Act + Assert: unknown with a reason, never a guess.
  const result = await orchestrator().coverageFor("cart.js");
  assert.equal(result.status, "unknown");
  assert.ok(result.reason.length > 0);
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
  // A fake empty listing: an unknown changed file triggers the list probe, which would otherwise start the real runner.
  return { requests, run: createOrchestrator({ root, dataDir, diff, adapters: [{ ...vitestAdapter({ spawn }), listSpecs: async () => [] }], env }) };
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
    writeFileSync(join(dir, "cart.js"), `${readFileSync(join(dir, "cart.js"), "utf8")}export function giftWrap(item) {\n  return { item, wrapped: true };\n}\n`);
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

test("dropping a deleted spec's tests keeps the map's commit and built-at, because the map was not rebuilt", async () => {
  // Arrange: a built map stamped with an old commit and time, then a diff that only deletes a spec.
  const dataDir = tempDir();
  await spied(dataDir).run.testChanges();
  const file = join(dataDir, "test-map.json");
  const built = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...built, commit: "old-commit", builtAt: "2020-01-01T00:00:00.000Z" }));
  const gone = ["diff --git a/cart.spec.js b/cart.spec.js", "deleted file mode 100644", "--- a/cart.spec.js", "+++ /dev/null", "@@ -1,20 +0,0 @@", ""];

  // Act
  await spied(dataDir, async () => gone.join("\n")).run.testChanges();

  // Assert: the tests are gone but the stamp is the one the map was built with
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(saved.tests), []);
  assert.equal(saved.commit, "old-commit");
  assert.equal(saved.builtAt, "2020-01-01T00:00:00.000Z");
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
    run: async (request) => { seen.push(request); return { results: [] }; },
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
  const spy: RunnerAdapter = { name: "spy", layer: "unit", detect: async () => true, run: async () => { ran = true; return { results: [] }; } };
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
  // Assert: each FAIL line carries its id (a baseline tag may follow), so the text alone is enough to call explain.
  for (const failure of three.failures) {
    assert.ok(three.text.split("\n").some((line) => line.startsWith("FAIL  ") && line.includes(` [${failure.id}]`)));
  }
});

test("each testChanges call appends one 'changes' record with the code hash, every test's id and status, and scrubbed failure ids only", async () => {
  // Arrange: a temp data folder, so the fixture stays untouched.
  const dataDir = tempDataDir();
  const run = orchestrator(dataDir);

  // Act: two runs over the same recording; dropping the test map makes the second a full run too, not a diff selection.
  const summary = await run.testChanges();
  rmSync(join(dataDir, "test-map.json"), { force: true });
  await run.testChanges();
  const runs = historyStore(dataDir).readRuns();

  // Assert: two records, tagged with the fake git's commit and code hash.
  assert.equal(runs.length, 2);
  for (const record of runs) {
    assert.equal(record.kind, "changes");
    assert.equal(record.commit, fakeCommit);
    assert.equal(record.codeHash, fakeCodeHash);
    assert.equal(record.base, "main");
    assert.ok(!Number.isNaN(Date.parse(record.at)), "at is a timestamp");
    assert.equal(record.results.length, 6);
  }
  // Assert: a failing test carries its id, status and the summary's failure id; a passing one has no failure id.
  const [first] = summary.failures;
  assert.deepEqual(runs[0].results.find((r) => r.testId === "cart.spec.js > cart applies a ten percent discount"), {
    testId: "cart.spec.js > cart applies a ten percent discount",
    status: "failed",
    failureId: first.id,
  });
  assert.equal(runs[0].results.filter((r) => r.status === "failed").length, 3);
  assert.ok(runs[0].results.filter((r) => r.status === "passed").every((r) => r.failureId === undefined));
  // Assert: messages and the secret never reach the history file.
  assert.ok(!JSON.stringify(runs).includes(secret));
  assert.ok(!JSON.stringify(runs).includes("expected"));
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
  const longValue = `{ ${"key: 'value', ".repeat(20)}}`;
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
function fakeLayer(layer: "unit" | "e2e", spec: { file: string; line: number; name: string; fn: string }, options: { name?: string; listSpecs?: string[] } = {}) {
  const requests: RunRequest[] = [];
  const adapter: RunnerAdapter = {
    name: options.name ?? `fake-${layer}`,
    layer,
    detect: async () => true,
    ...(options.listSpecs && { listSpecs: async () => options.listSpecs! }),
    run: async (request) => {
      requests.push(request);
      const results = [{ file: spec.file, line: spec.line, name: spec.name, status: "passed" as const, durationMs: 1 }];
      const coverage = request.coverage ? [{ id: `${spec.file} > ${spec.name}`, file: spec.file, line: spec.line, functions: [spec.fn] }] : undefined;
      return { results, coverage, durationMs: 1 };
    },
  };
  return { requests, adapter };
}

test("a full run records the adapter's name as the runner of each map test", async () => {
  // Arrange: one fake unit adapter named fake-unit.
  const dataDir = tempDir();
  const unit = fakeLayer("unit", { file: "cart.spec.js", line: 13, name: "cart applies a discount", fn: "cart.js#applyDiscount" });

  // Act: a full run builds the map.
  await createOrchestrator({ root, dataDir, adapters: [unit.adapter], env }).testChanges();
  const map = JSON.parse(readFileSync(join(dataDir, "test-map.json"), "utf8"));

  // Assert: the map test names the runner that ran it, next to its layer.
  assert.equal(map.tests["cart.spec.js > cart applies a discount"].runner, "fake-unit");
  assert.equal(map.tests["cart.spec.js > cart applies a discount"].layer, "unit");
});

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

test("in a mixed unit repo, a selected run sends each unit adapter only the specs it owns, from the map's runner or, for an old map, from listSpecs", async () => {
  // Arrange: two unit adapters detect the root; vitest owns a.spec.js, jest owns b.test.js, and both tests run applyDiscount.
  const dataDir = tempDir();
  const build = () => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    return { vitest, jest, with: (diff?: (root: string, base?: string) => Promise<string>) => createOrchestrator({ root, dataDir, diff, adapters: [vitest.adapter, jest.adapter], env }) };
  };
  await build().with().testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  assert.equal(map.tests["a.spec.js > a adds"].runner, "vitest");
  assert.equal(map.tests["b.test.js > b adds"].runner, "jest");

  // Act: a diff inside applyDiscount, with the map recording each runner.
  const recorded = build();
  await recorded.with(inApplyDiscount).testChanges();

  // Assert: each adapter got only its own file:line.
  assert.deepEqual(recorded.vitest.requests.map((r) => r.tests), [["a.spec.js:3"]]);
  assert.deepEqual(recorded.jest.requests.map((r) => r.tests), [["b.test.js:7"]]);

  // Arrange: an old map, written before runners were recorded.
  for (const t of Object.values<{ runner?: string }>(map.tests)) delete t.runner;
  writeFileSync(mapFile, JSON.stringify(map));

  // Act: the same diff.
  const old = build();
  await old.with(inApplyDiscount).testChanges();

  // Assert: the same split, from the adapters' listSpecs.
  assert.deepEqual(old.vitest.requests.map((r) => r.tests), [["a.spec.js:3"]]);
  assert.deepEqual(old.jest.requests.map((r) => r.tests), [["b.test.js:7"]]);
});

test("in a mixed unit repo, a selected spec no unit runner lists runs nowhere and lands in summary.notRun", async () => {
  // Arrange: an old map (no runner recorded) holds a.spec.js and b.test.js; later only vitest lists a.spec.js and no runner lists b.test.js.
  const dataDir = tempDir();
  const build = (listed: boolean) => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: listed ? ["b.test.js"] : [] });
    return { vitest, jest, with: (diff?: (root: string, base?: string) => Promise<string>) => createOrchestrator({ root, dataDir, diff, adapters: [vitest.adapter, jest.adapter], env }) };
  };
  await build(true).with().testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  for (const t of Object.values<{ runner?: string }>(map.tests)) delete t.runner;
  writeFileSync(mapFile, JSON.stringify(map));

  // Act: a diff both tests cover.
  const run = build(false);
  const summary = await run.with(inApplyDiscount).testChanges();

  // Assert: the listed spec ran on its owner, the unlisted one ran nowhere.
  assert.deepEqual(run.vitest.requests.map((r) => r.tests), [["a.spec.js:3"]]);
  assert.equal(run.jest.requests.length, 0);
  // Assert: it is reported, printed, and counted neither as passed nor as failed.
  assert.deepEqual(summary.notRun, ["b.test.js"]);
  assert.ok(summary.text.split("\n").includes("NOT RUN b.test.js: no unit runner lists it"));
  assert.equal(summary.total, 1);
  assert.equal(summary.failed, 0);
});

test("in a mixed unit repo, a full run hands each unit adapter exactly its own spec files, gives a file both list to the first adapter with a note, and a failing listing rejects", async () => {
  // Arrange: no map yet; vitest lists a.spec.js and shared.spec.js, jest lists b.test.js and shared.spec.js.
  const build = (jestLists: () => Promise<string[]>) => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js", "shared.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    jest.adapter.listSpecs = jestLists;
    return { vitest, jest, run: createOrchestrator({ root, dataDir: tempDir(), adapters: [vitest.adapter, jest.adapter], env }) };
  };

  // Act
  const mixed = build(async () => ["b.test.js", "shared.spec.js"]);
  const summary = await mixed.run.testChanges();

  // Assert: each runner is asked for exactly its files (never an empty list, which runs everything); the shared file went to vitest only.
  assert.deepEqual(mixed.vitest.requests.map((r) => r.tests), [["a.spec.js", "shared.spec.js"]]);
  assert.deepEqual(mixed.jest.requests.map((r) => r.tests), [["b.test.js"]]);
  assert.ok(summary.text.includes("shared.spec.js"), "a note names the file both runners list");

  // Act: jest cannot list its specs.
  const broken = build(async () => {
    throw new Error("jest --listTests failed");
  });

  // Assert: no guessed routing, and nothing ran.
  await assert.rejects(broken.run.testChanges(), OrchestratorConfigError);
  assert.equal(broken.vitest.requests.length, 0);
  assert.equal(broken.jest.requests.length, 0);
});

test("in a mixed unit repo, an explicit test and a flake check go to the runner that owns the file, and a file no runner lists is NOT RUN", async () => {
  // Arrange: a map built by a full run; vitest owns a.spec.js, jest owns b.test.js.
  const dataDir = tempDir();
  const build = () => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    return { vitest, jest, run: createOrchestrator({ root, dataDir, adapters: [vitest.adapter, jest.adapter], env }) };
  };
  await build().run.testChanges();

  // Act: an explicit test in jest's file.
  const explicit = build();
  await explicit.run.testChanges({ tests: ["b.test.js:4"] });

  // Assert: only jest was asked, with that filter.
  assert.deepEqual(explicit.jest.requests.map((r) => r.tests), [["b.test.js:4"]]);
  assert.equal(explicit.vitest.requests.length, 0);

  // Act: an explicit test in a file no runner lists.
  const unlisted = build();
  const summary = await unlisted.run.testChanges({ tests: ["c.test.js:2"] });

  // Assert: it ran nowhere and is reported.
  assert.equal(unlisted.vitest.requests.length + unlisted.jest.requests.length, 0);
  assert.deepEqual(summary.notRun, ["c.test.js"]);
  assert.ok(summary.text.split("\n").includes("NOT RUN c.test.js: no unit runner lists it"));

  // Act: a flake check of a jest test.
  const flake = build();
  const report = await flake.run.flakeCheck("b.test.js > b adds", 2);

  // Assert: only jest ran it.
  assert.equal(report.status, "ok");
  assert.equal(flake.jest.requests.length, 2);
  assert.equal(flake.vitest.requests.length, 0);

  // Act: a flake check of a test in an unlisted file.
  const none = build();
  const unknown = await none.run.flakeCheck("c.test.js > c adds", 2);

  // Assert: unknown with the NOT RUN reason, and nothing ran.
  assert.equal(unknown.status, "unknown");
  assert.equal("reason" in unknown && unknown.reason, "NOT RUN c.test.js: no unit runner lists it");
  assert.equal(none.vitest.requests.length + none.jest.requests.length, 0);
});

test("in a mixed unit repo, a failing listing on a full, selected or flake-check run is a scrubbed OrchestratorConfigError that names the runner", async () => {
  // Arrange: a map built with working listings; then jest's listing throws a message holding a secret.
  const dataDir = tempDir();
  const build = (broken: boolean, diff?: (root: string, base?: string) => Promise<string>, dir = dataDir) => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    if (broken) {
      jest.adapter.listSpecs = async () => {
        throw new Error(`jest --listTests failed near ${secret}`);
      };
    }
    return { vitest, jest, run: createOrchestrator({ root, dataDir: dir, diff, adapters: [vitest.adapter, jest.adapter], env }) };
  };
  await build(false).run.testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  for (const t of Object.values<{ runner?: string }>(map.tests)) delete t.runner;
  writeFileSync(mapFile, JSON.stringify(map));
  const isScrubbedConfigError = (error: unknown) =>
    error instanceof OrchestratorConfigError && error.message.includes("could not list jest test files") && error.message.includes("[redacted]") && !error.message.includes(secret);

  // Act and assert: a full run (no map), a selected run and an explicit run on the old map, and a flake check.
  await assert.rejects(build(true, undefined, tempDir()).run.testChanges(), isScrubbedConfigError);
  await assert.rejects(build(true, inApplyDiscount).run.testChanges(), isScrubbedConfigError);
  await assert.rejects(build(true).run.testChanges({ tests: ["b.test.js:4"] }), isScrubbedConfigError);
  await assert.rejects(build(true).run.flakeCheck("b.test.js > b adds", 2), isScrubbedConfigError);
  // Nothing ran on the selected run.
  const selected = build(true, inApplyDiscount);
  await selected.run.testChanges().catch(() => undefined);
  assert.equal(selected.vitest.requests.length + selected.jest.requests.length, 0);
});

test("in a mixed unit repo, a recorded runner that no detected adapter has falls back to the listings instead of dropping the filter", async () => {
  // Arrange: a map whose tests name a runner that is gone ("mocha"); vitest and jest still list their files.
  const dataDir = tempDir();
  const build = () => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    return { vitest, jest, run: createOrchestrator({ root, dataDir, diff: inApplyDiscount, adapters: [vitest.adapter, jest.adapter], env }) };
  };
  await build().run.testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  for (const t of Object.values<{ runner?: string }>(map.tests)) t.runner = "mocha";
  writeFileSync(mapFile, JSON.stringify(map));

  // Act
  const run = build();
  const summary = await run.run.testChanges();

  // Assert: each filter reached its listing's owner, and nothing was dropped.
  assert.deepEqual(run.vitest.requests.map((r) => r.tests), [["a.spec.js:3"]]);
  assert.deepEqual(run.jest.requests.map((r) => r.tests), [["b.test.js:7"]]);
  assert.equal(summary.total, 2);
});

test("in a mixed unit repo, a run that already probed the listings does not ask each runner to list again", async () => {
  // Arrange: a map; then a diff in a changed non-spec file the map has never seen, so the probe lists specs, and an old map so routing needs listings too.
  const dataDir = tempDir();
  let calls = 0;
  const build = (diff?: (root: string, base?: string) => Promise<string>) => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: ["b.test.js"] });
    for (const a of [vitest.adapter, jest.adapter]) {
      const list = a.listSpecs!;
      a.listSpecs = async (r, e) => {
        calls++;
        return list(r, e);
      };
    }
    return createOrchestrator({ root, dataDir, diff, adapters: [vitest.adapter, jest.adapter], env });
  };
  await build().testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  for (const t of Object.values<{ runner?: string }>(map.tests)) delete t.runner;
  writeFileSync(mapFile, JSON.stringify(map));
  const newFileAndCart = async () => [await inApplyDiscount(), "diff --git a/helper.js b/helper.js", "--- a/helper.js", "+++ b/helper.js", "@@ -1 +1 @@", ""].join(String.fromCharCode(10));
  calls = 0;

  // Act
  await build(newFileAndCart).testChanges();

  // Assert: two adapters, each listed once for the whole run.
  assert.equal(calls, 2);
});

test("in a mixed unit repo, a changed spec that is NOT RUN keeps its tests in the map", async () => {
  // Arrange: a map with a.spec.js and b.test.js (old map, no runner); then both specs change and no runner lists b.test.js, so a.spec.js runs and the map is merged.
  const dataDir = tempDir();
  const build = (listed: boolean) => {
    const vitest = fakeLayer("unit", { file: "a.spec.js", line: 3, name: "a adds", fn: "cart.js#applyDiscount" }, { name: "vitest", listSpecs: ["a.spec.js"] });
    const jest = fakeLayer("unit", { file: "b.test.js", line: 7, name: "b adds", fn: "cart.js#applyDiscount" }, { name: "jest", listSpecs: listed ? ["b.test.js"] : [] });
    const touch = (f: string) => [`diff --git a/${f} b/${f}`, `--- a/${f}`, `+++ b/${f}`, "@@ -1 +1 @@"];
    const diff = async () => [...touch("a.spec.js"), ...touch("b.test.js"), ""].join(String.fromCharCode(10));
    return createOrchestrator({ root, dataDir, diff, adapters: [vitest.adapter, jest.adapter], env });
  };
  await build(true).testChanges();
  const mapFile = join(dataDir, "test-map.json");
  const map = JSON.parse(readFileSync(mapFile, "utf8"));
  for (const t of Object.values<{ runner?: string }>(map.tests)) delete t.runner;
  writeFileSync(mapFile, JSON.stringify(map));

  // Act: the changed spec b.test.js is no longer listed by any runner.
  const summary = await build(false).testChanges();

  // Assert: it did not run, and its stored test is still in the map.
  assert.deepEqual(summary.notRun, ["b.test.js"]);
  assert.ok(JSON.parse(readFileSync(mapFile, "utf8")).tests["b.test.js > b adds"]);
});

test("the default adapters are Vitest, Jest, Playwright then Maestro, and the Vitest and Playwright ones detect a root with both configs", async () => {
  // Act
  const adapters = defaultAdapters();

  // Assert: the shop app has a Vitest config and a Playwright config; the Vitest-only app is not an e2e root.
  assert.deepEqual(adapters.map((a) => [a.name, a.layer]), [["vitest", "unit"], ["jest", "unit"], ["playwright", "e2e"], ["maestro", "e2e"]]);
  assert.deepEqual(await Promise.all(adapters.map((a) => a.detect(shopRoot))), [true, false, true, false]);
  assert.equal(await adapters[2].detect(root), false);
});

test("on the mixed-app fixture the default adapters detect Vitest and Jest but not Playwright or Maestro", async () => {
  // Arrange: a repo with a Vitest config and a Jest config side by side (a mixed unit repo).
  const mixedRoot = join(import.meta.dirname, "fixtures", "mixed-app");

  // Act
  const adapters = defaultAdapters();

  // Assert: both unit runners detect it, so routing applies; there is no e2e config.
  assert.deepEqual(await Promise.all(adapters.map((a) => a.detect(mixedRoot))), [true, true, false, false]);
});

// price.js: formatPrice is lines 2-4 of the shop fixture; a -U0 diff against line 3.
const inFormatPrice = async () => ["diff --git a/price.js b/price.js", "--- a/price.js", "+++ b/price.js", "@@ -3 +3 @@", ""].join(String.fromCharCode(10));

test("across layers, a diff in a function both layers run sends each adapter its own test (scope all) and links the e2e failure to the unit failure", async () => {
  // Arrange: build the map from both recordings, then change only formatPrice.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const second = shopOrchestrator({ dataDir, diff: inFormatPrice });

  // Act: scope "all", so the e2e test runs even though the unit test on the same function fails (auto would skip it, see below).
  const summary = await second.run.testChanges({ scope: "all" });

  // Assert: Vitest got only the unit file:line and Playwright only the e2e one, and the header counts both of the 11 mapped tests.
  assert.deepEqual(second.vitestRequests.map((r) => r.tests), [["price.spec.js:5"]]);
  assert.deepEqual(second.playwrightRequests.map((r) => r.tests), [["e2e/shop.e2e.js:4"]]);
  assert.ok(summary.text.split("\n")[0].startsWith("Ran 2/11 tests · 1 changed functions · "));
  assert.equal(summary.failed, 2);
  // Assert: one root cause anchored on the unit failure, linking the e2e failure with high confidence via formatPrice.
  const idOf = (file: string) => summary.failures.find((f) => f.file === file)?.id;
  const unitId = idOf("price.spec.js");
  const e2eId = idOf("e2e/shop.e2e.js");
  assert.ok(unitId && e2eId);
  assert.deepEqual(summary.rootCauses, [{ failure: unitId, functions: ["price.js#formatPrice"], links: [{ failure: e2eId, confidence: "high", via: ["price.js#formatPrice"] }] }]);
  // Assert: the text carries the e2e part of the Pinned line.
  assert.match(summary.text, /Pinned: .* · browser chromium · viewport 1280x720 · hosts /);

  // Act: the same diff in the default "auto" scope.
  const auto = shopOrchestrator({ dataDir, diff: inFormatPrice });
  const autoSummary = await auto.run.testChanges();

  // Assert: the e2e test runs formatPrice, which the failing unit test ran, so Playwright is not called and the test is listed as skipped.
  assert.deepEqual(auto.vitestRequests.map((r) => r.tests), [["price.spec.js:5"]]);
  assert.equal(auto.playwrightRequests.length, 0);
  assert.deepEqual(autoSummary.skipped.map((t) => t.id), [`e2e/shop.e2e.js > ${summary.failures.find((f) => f.file === "e2e/shop.e2e.js")?.name ?? ""}`]);
});

// stock.js: inStock is lines 3-5 of the shop fixture; only the app server and a unit spec run it.
const inStockFn = async () => ["diff --git a/stock.js b/stock.js", "--- a/stock.js", "+++ b/stock.js", "@@ -4 +4 @@", ""].join(String.fromCharCode(10));

test("a diff in server-only code selects the unit specs and the e2e test whose page request reached it", async () => {
  // Arrange: build the map from both recordings, then change only inStock, which no browser code runs.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const second = shopOrchestrator({ dataDir, diff: inStockFn });

  // Act
  const summary = await second.run.testChanges({ scope: "all" });

  // Assert: both stock.spec.js tests and the e2e price test are selected, each adapter getting only its own.
  assert.deepEqual(second.vitestRequests.map((r) => r.tests), [["stock.spec.js:5", "stock.spec.js:9"]]);
  assert.deepEqual(second.playwrightRequests.map((r) => r.tests), [["e2e/shop.e2e.js:4"]]);
  assert.ok(summary.text.split("\n")[0].startsWith("Ran 3/11 tests · 1 changed functions · "));
});

const addsCheckout = async () => ["diff --git a/e2e/checkout.e2e.js b/e2e/checkout.e2e.js", "new file mode 100644", "--- /dev/null", "+++ b/e2e/checkout.e2e.js", "@@ -0,0 +1,3 @@", ""].join(String.fromCharCode(10));

test("a new e2e spec the runner lists but the map lacks runs everything and is not reported as uncovered source", async () => {
  // Arrange: build the map, then add e2e/checkout.e2e.js (not matching the .spec/.test pattern) that Playwright's list mode includes.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const second = shopOrchestrator({ dataDir, diff: addsCheckout, listSpecs: { playwright: async () => ["e2e/shop.e2e.js", "e2e/checkout.e2e.js"] } });

  // Act
  const summary = await second.run.testChanges();

  // Assert: a full run with the new-file note, both adapters asked to run all, and no UNCOVERED line for the spec's own functions.
  assert.match(summary.text, /Ran all tests: new test file e2e\/checkout\.e2e\.js is not in the test map/);
  assert.deepEqual(second.vitestRequests.map((r) => r.tests), [[]]);
  assert.deepEqual(second.playwrightRequests.map((r) => r.tests), [[]]);
  assert.ok(!summary.text.includes("UNCOVERED"));
});

test("a change to price.js alone never lists test files", async () => {
  // Arrange: counting listings on both adapters.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  let listed = 0;
  const count = async () => {
    listed++;
    return [];
  };
  const second = shopOrchestrator({ dataDir, diff: inFormatPrice, listSpecs: { vitest: count, playwright: count } });

  // Act
  const summary = await second.run.testChanges({ scope: "all" });

  // Assert: the change was selected (not a full run) and no probe started.
  assert.deepEqual(second.vitestRequests.map((r) => r.tests), [["price.spec.js:5"]]);
  assert.ok(summary.text.split("\n")[0].startsWith("Ran 2/11 tests"));
  assert.equal(listed, 0);
});

test("a runner whose list probe throws gives a full run that names the runner", async () => {
  // Arrange: an unknown changed file, and a Playwright listing that fails.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const second = shopOrchestrator({
    dataDir,
    diff: addsCheckout,
    listSpecs: {
      playwright: async () => {
        throw new Error("config is broken");
      },
    },
  });

  // Act
  const summary = await second.run.testChanges();

  // Assert
  assert.match(summary.text, /Ran all tests: could not list playwright test files: config is broken/);
  assert.deepEqual(second.playwrightRequests.map((r) => r.tests), [[]]);
});

test("with no run on main in the history the text says the baseline is unknown and no FAIL line is tagged", async () => {
  // Act: an empty history.
  const summary = await orchestrator().testChanges();

  // Assert: the Baseline line says why, and nothing claims new or pre-existing.
  assert.ok(summary.text.split("\n").includes("Baseline: unknown (no run on main)"));
  assert.ok(!summary.text.includes("[new]") && !summary.text.includes("[pre-existing]"));
  assert.ok(summary.failures.every((f) => f.baseline === undefined));
});

test("a clean run at the merge base with one failure id makes that FAIL line [pre-existing] and the others [new]", async () => {
  // Arrange: learn the failure ids from a throwaway run, then seed history. Only the last record qualifies as baseline.
  const ids = (await orchestrator().testChanges()).failures.map((f) => f.id);
  const dataDir = tempDataDir();
  const seed = { at: "2026-01-01T00:00:00.000Z", commit: fakeMergeBase, base: "main" };
  historyStore(dataDir).appendRun({ ...seed, kind: "flake-check", codeHash: fakeMergeBase, results: [{ testId: "x > y", status: "failed", failureId: ids[1] }] });
  historyStore(dataDir).appendRun({ ...seed, kind: "changes", codeHash: fakeCodeHash, results: [{ testId: "x > y", status: "failed", failureId: ids[2] }] });
  historyStore(dataDir).appendRun({ ...seed, kind: "changes", codeHash: fakeMergeBase, results: [{ testId: "a > b", status: "failed", failureId: ids[0] }] });

  // Act
  const summary = await orchestrator(dataDir).testChanges();

  // Assert: only the run at the merge base counts (not a flake-check, not another code hash).
  const line = (id: string) => summary.text.split("\n").find((l) => l.includes(` [${id}]`));
  assert.ok(line(ids[0])?.endsWith(` [${ids[0]}] [pre-existing]`));
  assert.ok(line(ids[1])?.endsWith(` [${ids[1]}] [new]`));
  assert.ok(line(ids[2])?.endsWith(` [${ids[2]}] [new]`));
  assert.deepEqual(summary.failures.map((f) => f.baseline), ["pre-existing", "new", "new"]);
  assert.ok(summary.text.split("\n").includes(`Baseline: main @ ${fakeMergeBase.slice(0, 7)}`));
});

const flakyId = "cart.spec.js > cart applies a ten percent discount";
const seedPass = (dataDir: string, codeHash: string) =>
  historyStore(dataDir).appendRun({ at: "2026-01-01T00:00:00.000Z", kind: "changes", commit: codeHash, codeHash, base: "main", results: [{ testId: flakyId, status: "passed" }] });

test("a failing test that passed earlier at the same code hash prints FLAKY 1/2 (ignored) and leaves failures and failed", async () => {
  // Arrange: history holds a pass of a test this run fails, at the same code hash.
  const dataDir = tempDataDir();
  seedPass(dataDir, fakeCodeHash);

  // Act
  const summary = await orchestrator(dataDir).testChanges();

  // Assert: the line is printed, the test is out of the failures, and the other two failures stay.
  assert.ok(summary.text.split("\n").includes(`FLAKY ${flakyId} 1/2 (ignored)`));
  assert.deepEqual(summary.flaky, [{ testId: flakyId, passed: 1, runs: 2 }]);
  assert.equal(summary.failed, 2);
  assert.equal(summary.failures.length, 2);
  assert.ok(!summary.failures.some((f) => f.name === "cart applies a ten percent discount"));
  assert.ok(summary.text.split("\n").includes("Failed: 2"));
});

test("a testChanges run writes last-summary.json with flaky and rootCauses", async () => {
  // Arrange: a prior pass at the same code hash makes this run's failure flaky.
  const dataDir = tempDataDir();
  seedPass(dataDir, fakeCodeHash);

  // Act
  const summary = await orchestrator(dataDir).testChanges();

  // Assert: another process can read the same flaky and rootCauses from disk; the text is left out.
  const saved = JSON.parse(readFileSync(join(dataDir, "last-summary.json"), "utf8"));
  assert.deepEqual(saved.flaky, summary.flaky);
  assert.equal(saved.flaky.length, 1);
  assert.deepEqual(saved.rootCauses, summary.rootCauses);
  assert.equal(saved.failed, summary.failed);
  assert.equal("text" in saved, false);
});

test("a pass at a different code hash does not mark a failing test flaky", async () => {
  // Arrange: the earlier pass was on other code.
  const dataDir = tempDataDir();
  seedPass(dataDir, "d1ffe00000000000000000000000000000000003");

  // Act
  const summary = await orchestrator(dataDir).testChanges();

  // Assert: still a plain failure, no FLAKY line.
  assert.deepEqual(summary.flaky, []);
  assert.equal(summary.failed, 3);
  assert.ok(!summary.text.includes("FLAKY"));
});

// A RunnerAdapter that records every request and answers from a script: `outcome(call, request)` gives the results of that run.
function scripted(outcome: (call: number, request: RunRequest) => TestResult[]) {
  const requests: RunRequest[] = [];
  const adapter: RunnerAdapter = {
    name: "scripted",
    layer: "unit",
    detect: async () => true,
    run: async (request) => {
      requests.push(request);
      return { results: outcome(requests.length - 1, request) };
    },
  };
  return { adapter, requests };
}

const targetName = "cart applies a (10%) discount [x]";
const targetId = `cart.spec.js > ${targetName}`;
const resultOf = (name: string, status: TestResult["status"]): TestResult => ({ file: "cart.spec.js", line: 3, name, status, durationMs: 1, message: status === "failed" ? "expected 1 to be 2" : undefined });
// The target fails on the 3rd and 8th run (call 2 and 7); its neighbour always passes. An anchored run holds only the target.
const flakyScript = (call: number, request: RunRequest) => [
  resultOf(targetName, call === 2 || call === 7 ? "failed" : "passed"),
  ...(request.testNamePattern === undefined ? [resultOf("cart empty cart totals zero", "passed")] : []),
];

test("flakeCheck runs the test's file 10 times, 5 in order with an anchored name pattern and 5 shuffled with distinct seeds, and reports the target's passes", async () => {
  // Arrange
  const { adapter, requests } = scripted(flakyScript);
  const run = createOrchestrator({ root, adapters: [adapter], env, dataDir: tempDataDir(), git: fakeGit() });

  // Act
  const report = await run.flakeCheck(targetId, 10);

  // Assert: 8 of 10 runs passed the target; 5 runs were shuffled.
  assert.deepEqual({ ...report, text: undefined }, { ...{ status: "ok", passed: 8, runs: 10, shuffled: 5 }, text: undefined });
  assert.equal(requests.length, 10);
  assert.ok(requests.every((r) => r.tests.length === 1 && r.tests[0] === "cart.spec.js"), "every run carries the test's file");
  // Assert: the first 5 are in file order, filtered to the test by an anchored, regex-escaped pattern.
  for (const r of requests.slice(0, 5)) {
    assert.equal(r.shuffleSeed, undefined);
    const pattern = new RegExp(r.testNamePattern ?? "$^");
    assert.ok(r.testNamePattern?.startsWith("^") && r.testNamePattern.endsWith("$"));
    assert.ok(pattern.test(targetName) && !pattern.test(`${targetName} and more`) && !pattern.test(`more ${targetName}`));
  }
  // Assert: the last 5 are shuffled with seeds 1..5 and the whole file (no name filter).
  assert.deepEqual(requests.slice(5).map((r) => r.shuffleSeed), [1, 2, 3, 4, 5]);
  assert.ok(requests.slice(5).every((r) => r.testNamePattern === undefined));
});

test("flakeCheck appends one 'flake-check' record per run to the history", async () => {
  // Arrange
  const dataDir = tempDataDir();
  const run = createOrchestrator({ root, adapters: [scripted(flakyScript).adapter], env, dataDir, git: fakeGit() });

  // Act
  await run.flakeCheck(targetId, 10);
  const records = historyStore(dataDir).readRuns();

  // Assert: 10 flake-check records at the current code hash; the failing runs carry the target as failed.
  assert.equal(records.length, 10);
  assert.ok(records.every((r) => r.kind === "flake-check" && r.codeHash === fakeCodeHash && r.commit === fakeCommit));
  assert.deepEqual(records.map((r) => r.results.find((t) => t.testId === targetId)?.status), [
    "passed", "passed", "failed", "passed", "passed", "passed", "passed", "failed", "passed", "passed",
  ]);
  assert.equal(records[2].results[0].failureId?.[0], "f");
  assert.equal(records[0].results[0].failureId, undefined);
});

test("flakeCheck accepts a failure id from the last run and checks that failure's test", async () => {
  // Arrange: a run in which the target fails, so the summary holds its failure id.
  const { adapter, requests } = scripted((_call, request) => flakyScript(2, request));
  const run = createOrchestrator({ root, adapters: [adapter], env, dataDir: tempDataDir(), git: fakeGit() });
  const summary = await run.testChanges();
  requests.length = 0;

  // Act
  const report = await run.flakeCheck(summary.failures[0].id, 4);

  // Assert: the id resolved to the test (anchored to its name), 4 runs, 2 shuffled; the stub fails it on every run.
  assert.deepEqual({ ...report, text: undefined }, { ...{ status: "ok", passed: 0, runs: 4, shuffled: 2 }, text: undefined });
  assert.equal(requests.length, 4);
  assert.ok(requests[0].testNamePattern?.includes("cart applies a"));
});

test("flakeCheck returns status unknown with a reason for an unknown test id or runs below 1, and records nothing", async () => {
  // Arrange
  const dataDir = tempDataDir();
  const { adapter, requests } = scripted(flakyScript);
  const run = createOrchestrator({ root, adapters: [adapter], env, dataDir, git: fakeGit() });

  // Act + Assert: not an id of the form `file > name`, a test the file lacks, and bad run counts.
  const cases = [await run.flakeCheck("nope"), await run.flakeCheck("cart.spec.js > no such test", 4), await run.flakeCheck(targetId, 0), await run.flakeCheck(targetId, -3)];
  for (const report of cases) {
    assert.equal(report.status, "unknown");
    assert.ok("reason" in report && report.reason.length > 0);
  }
  // Assert: only the "test the file lacks" case needed a run (to find out); nothing reached the history.
  assert.equal(requests.length, 1);
  assert.equal(historyStore(dataDir).readRuns().length, 0);
});

test("a flaky failure's history record keeps its failure id, so a later branch run can match it as pre-existing", async () => {
  // Arrange: a pass of the test at this code hash makes this run's failure flaky.
  const dataDir = tempDataDir();
  seedPass(dataDir, fakeCodeHash);

  // Act
  const summary = await orchestrator(dataDir).testChanges();
  const record = historyStore(dataDir).readRuns().at(-1);

  // Assert: the flaky test left `failures`, but its record is failed and carries a failure id.
  assert.equal(summary.flaky.length, 1);
  const entry = record?.results.find((r) => r.testId === flakyId);
  assert.equal(entry?.status, "failed");
  assert.ok(entry?.failureId, "failure id kept");
  assert.equal(record?.results.filter((r) => r.failureId).length, 3);
});

test("a test that failed earlier at this code hash and passes now is also printed as FLAKY, never hidden", async () => {
  // Arrange: history holds a fail of a test that passes in this run.
  const dataDir = tempDataDir();
  const passingId = "cart.spec.js > cart empty cart totals zero";
  const { adapter } = scripted(() => [resultOf("cart empty cart totals zero", "passed")]);
  historyStore(dataDir).appendRun({ at: "2026-01-01T00:00:00.000Z", kind: "changes", commit: fakeCodeHash, codeHash: fakeCodeHash, base: "main", results: [{ testId: passingId, status: "failed", failureId: "f1" }] });

  // Act
  const summary = await createOrchestrator({ root, adapters: [adapter], env, dataDir, git: fakeGit() }).testChanges();

  // Assert: a FLAKY line for the passing test; it was no failure, so the counts stay clean.
  assert.ok(summary.text.split("\n").includes(`FLAKY ${passingId} 1/2 (ignored)`));
  assert.deepEqual(summary.flaky, [{ testId: passingId, passed: 1, runs: 2 }]);
  assert.equal(summary.failed, 0);
});

test("a pass older than the last 19 runs at the code hash does not mark a failure flaky", async () => {
  // Arrange: 20 earlier runs at this hash; the oldest passed, the 19 newer ones failed.
  const dataDir = tempDataDir();
  const at = "2026-01-01T00:00:00.000Z";
  for (let i = 0; i < 20; i++) {
    historyStore(dataDir).appendRun({ at, kind: "changes", commit: fakeCodeHash, codeHash: fakeCodeHash, base: "main", results: [{ testId: flakyId, status: i === 0 ? "passed" : "failed", ...(i === 0 ? {} : { failureId: "f1" }) }] });
  }

  // Act
  const summary = await orchestrator(dataDir).testChanges();

  // Assert: the pass fell out of the window, so the failure stands.
  assert.deepEqual(summary.flaky, []);
  assert.equal(summary.failed, 3);
});

test("flakeCheck reports only the runs that held the target", async () => {
  // Arrange: the 3rd run lacks the target.
  const { adapter } = scripted((call, request) => (call === 2 ? [resultOf("cart empty cart totals zero", "passed")] : flakyScript(0, request)));
  const run = createOrchestrator({ root, adapters: [adapter], env, dataDir: tempDataDir(), git: fakeGit() });

  // Act
  const report = await run.flakeCheck(targetId, 4);

  // Assert: 3 runs held the target (all passed); shuffled counts only the held ones (runs 3 and 4 were shuffled, run 3 lacked it).
  assert.deepEqual({ ...report, text: undefined }, { ...{ status: "ok", passed: 3, runs: 3, shuffled: 1 }, text: undefined });
});

test("flakeCheck reads the commit and code hash once, whatever the number of runs", async () => {
  // Arrange: a git port that counts its calls and returns a new hash each time.
  let calls = 0;
  const git: GitPort = { commit: () => { calls++; return fakeCommit; }, codeHash: () => { calls++; return `${fakeCodeHash}+${calls}`; }, mergeBase: () => null };
  const dataDir = tempDataDir();
  const run = createOrchestrator({ root, adapters: [scripted(flakyScript).adapter], env, dataDir, git });

  // Act
  await run.flakeCheck(targetId, 6);

  // Assert: two reads in total, and every record shares one code hash.
  assert.equal(calls, 2);
  assert.equal(new Set(historyStore(dataDir).readRuns().map((r) => r.codeHash)).size, 1);
});

test("coverageFor after a replayed run lists each function of the file with the tests that run it, and narrows to one symbol", async () => {
  // Arrange: a replayed full run builds the map.
  const dataDir = tempDir();
  const orch = orchestrator(dataDir);
  await orch.testChanges();

  // Act
  const whole = await orch.coverageFor("cart.js");
  const one = await orch.coverageFor("cart.js", "applyDiscount");

  // Assert: ok, with every function of the file and the test ids that run it.
  assert.equal(whole.status, "ok");
  if (whole.status !== "ok" || one.status !== "ok") return;
  const idsOf = (name: string) => whole.functions.find((f) => f.name === name)?.tests.map((t) => t.id);
  assert.deepEqual(idsOf("applyDiscount"), ["cart.spec.js > cart applies a ten percent discount"]);
  assert.deepEqual(idsOf("total"), [
    "cart.spec.js > cart totals line items",
    "cart.spec.js > cart an empty cart totals zero",
    "cart.spec.js > cart a one item cart totals that item",
    "cart.spec.js > cart free items cost nothing",
  ]);
  assert.deepEqual(idsOf("shippingFee"), []);
  assert.ok(whole.functions.every((f) => f.tests.every((t) => t.layer === "unit")));
  // Assert: the symbol narrows to that function only, and the text carries it with its range and layer.
  assert.deepEqual(one.functions.map((f) => f.name), ["applyDiscount"]);
  assert.equal(one.text, "cart.js#applyDiscount 5-7  ← 1 test: cart.spec.js > cart applies a ten percent discount (unit)");
  assert.match(whole.text, /cart\.js#shippingFee 17-19 {2}UNCOVERED/);
});

test("coverageFor says unknown, with a reason, for an unmapped file, an unmapped symbol, and when there is no map", async () => {
  // Arrange: one orchestrator with a map, one with a fresh data dir.
  const mapped = orchestrator();
  await mapped.testChanges();

  // Act
  const file = await mapped.coverageFor("nope.js");
  const symbol = await mapped.coverageFor("cart.js", "nothing");
  const noMap = await orchestrator().coverageFor("cart.js");

  // Assert: each is unknown with a reason that is also its text.
  assert.deepEqual(file, { status: "unknown", reason: "the test map does not know nope.js", text: "unknown: the test map does not know nope.js" });
  assert.equal(symbol.status, "unknown");
  assert.equal(noMap.status, "unknown");
  assert.match(noMap.text, /^unknown: test map missing/);
});

test("explain's text holds the message and trace without the secret, and the unknown result's text is its reason", async () => {
  // Arrange: a run whose third failure carries the secret token.
  const run = orchestrator();
  const summary = await run.testChanges();

  // Act
  const third = await run.explain(summary.failures[2].id);
  const unknown = await run.explain("fdeadbeef");

  // Assert: the text is the message and the trace, scrubbed.
  assert.ok("stack" in third);
  assert.ok(third.text.includes(third.message.split("\n")[0]), "the message is in the text");
  assert.ok(third.stack.every((frame) => third.text.includes(frame)), "every kept frame is in the text");
  assert.ok(!third.text.includes(secret) && third.text.includes("[redacted]"), "secret scrubbed from the text");
  // Assert: unknown has text equal to its reason.
  assert.ok("reason" in unknown);
  assert.equal(unknown.text, unknown.reason);
});

test("flakeCheck's text reads '<testId> passed p/n (s shuffled)', or the reason when unknown", async () => {
  // Arrange
  const { adapter } = scripted(flakyScript);
  const run = createOrchestrator({ root, adapters: [adapter], env, dataDir: tempDataDir(), git: fakeGit() });

  // Act
  const ok = await run.flakeCheck(targetId, 10);
  const unknown = await run.flakeCheck("nope");

  // Assert
  assert.equal(ok.text, `${targetId} passed 8/10 (5 shuffled)`);
  assert.ok("reason" in unknown);
  assert.equal(unknown.text, unknown.reason);
});

test("explain works from a second orchestrator sharing the data folder, and a later run with no failures empties it", async () => {
  // Arrange: one orchestrator runs; a second one on the same data folder never runs (another process).
  const dataDir = tempDataDir();
  const summary = await orchestrator(dataDir).testChanges();
  const other = orchestrator(dataDir);

  // Act + Assert: the second one explains an id from the first one's run.
  const detail = await other.explain(summary.failures[1].id);
  assert.ok("message" in detail && detail.message.includes("one item: expected 1 to be 2"), "detail from the shared folder");
  assert.ok(!JSON.stringify(detail).includes(secret), "scrubbed on disk too");

  // Act: a later run with no failures overwrites the record.
  const none: RunnerAdapter = { name: "none", layer: "unit", detect: async () => true, run: async () => ({ results: [] }) };
  await createOrchestrator({ root, dataDir, adapters: [none], env, git: fakeGit() }).testChanges();

  // Assert: the old id is now unknown, as it would be in memory.
  const gone = await orchestrator(dataDir).explain(summary.failures[1].id);
  assert.ok("status" in gone && gone.status === "unknown", "emptied by the clean run");
});

test("flakeCheck in a second orchestrator on the same data folder resolves a failure id from the first one's run", async () => {
  // Arrange: one orchestrator runs and fails the target; a second one on the same folder never runs (another process).
  const dataDir = tempDataDir();
  const first = createOrchestrator({ root, adapters: [scripted((_call, request) => flakyScript(2, request)).adapter], env, dataDir, git: fakeGit() });
  const summary = await first.testChanges();
  const { adapter, requests } = scripted(flakyScript);
  const other = createOrchestrator({ root, adapters: [adapter], env, dataDir, git: fakeGit() });

  // Act
  const report = await other.flakeCheck(summary.failures[0].id, 2);

  // Assert: the id stood for its test, so the check ran it instead of calling the id "not a test id".
  assert.equal(report.status, "ok");
  assert.equal(requests.length, 2);
});

test("a run that fails after saving the failures still leaves the data folder ignoring itself", async () => {
  // Arrange: git fails after the failures are saved but before history writes anything.
  const dataDir = tempDataDir();
  const git: GitPort = { ...fakeGit(), mergeBase: () => { throw new Error("git broke"); } };
  const run = createOrchestrator({ root, dataDir, adapters: [vitestAdapter({ spawn: replay })], env, git });

  // Act
  await assert.rejects(run.testChanges(), OrchestratorConfigError);

  // Assert: the saved messages and traces cannot reach the repo's git.
  assert.ok(existsSync(join(dataDir, "last-failures.json")));
  assert.equal(readFileSync(join(dataDir, ".gitignore"), "utf8"), "*\n");
});

const e2eId = "e2e/shop.e2e.js > shop shows the formatted price";

test("flakeCheck of an e2e test goes to Playwright only, every run in file order narrowed to the test's line", async () => {
  // Arrange: build the shop map, so the test's layer and line are known.
  const dataDir = tempDir();
  const shop = shopOrchestrator({ dataDir });
  await shop.run.testChanges();
  shop.vitestRequests.length = 0;
  shop.playwrightRequests.length = 0;

  // Act
  const report = await shop.run.flakeCheck(e2eId, 4);

  // Assert: 4 Playwright requests, none to Vitest, each narrowed by file:line with no seed or name pattern.
  assert.equal(shop.vitestRequests.length, 0);
  assert.equal(shop.playwrightRequests.length, 4);
  for (const r of shop.playwrightRequests) {
    assert.deepEqual(r.tests, ["e2e/shop.e2e.js:4"]);
    assert.equal(r.shuffleSeed, undefined);
    assert.equal(r.testNamePattern, undefined);
  }
  assert.equal(report.status, "ok");
  assert.ok(report.status === "ok");
  assert.equal(report.runs, 4);
  assert.equal(report.shuffled, 0);
});

test("flakeCheck's text for an e2e test says it ran in file order only", async () => {
  // Arrange
  const shop = shopOrchestrator({ dataDir: tempDir() });
  await shop.run.testChanges();

  // Act
  const report = await shop.run.flakeCheck(e2eId, 4);

  // Assert: the wording says why no run was shuffled.
  assert.equal(report.text, `${e2eId} passed 0/4 (in file order only: Playwright has no seeded shuffle)`);
});

test("flakeCheck without a map goes to the unit adapter even when an e2e adapter is detected too", async () => {
  // Arrange
  const unit = scripted(flakyScript);
  const e2e = scripted(flakyScript);
  const run = createOrchestrator({ root, adapters: [{ ...e2e.adapter, layer: "e2e" }, unit.adapter], env, dataDir: tempDataDir(), git: fakeGit() });

  // Act
  const report = await run.flakeCheck(targetId, 2);

  // Assert: the unit adapter ran both times, the e2e one never.
  assert.equal(report.status, "ok");
  assert.equal(unit.requests.length, 2);
  assert.equal(e2e.requests.length, 0);
});

test("flakeCheck rejects, naming the layer, when the map puts the file in e2e and no e2e adapter is detected", async () => {
  // Arrange: a map from the shop recordings, then an orchestrator over the same folder with only a unit adapter.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const unit = scripted(flakyScript);
  const run = createOrchestrator({ root: shopRoot, adapters: [unit.adapter], env, dataDir, git: fakeGit() });

  // Act + Assert
  await assert.rejects(run.flakeCheck(e2eId, 2), (error) => error instanceof OrchestratorConfigError && /no e2e test runner detected/.test(error.message));
  assert.equal(unit.requests.length, 0);
});

test("flakeCheck of an e2e test the map does not hold runs the whole file and reports it unknown when the file lacks it", async () => {
  // Arrange: the map knows the e2e file, not this test name.
  const dataDir = tempDir();
  await shopOrchestrator({ dataDir }).run.testChanges();
  const e2e = scripted(() => []);
  const run = createOrchestrator({ root: shopRoot, adapters: [{ ...e2e.adapter, layer: "e2e" }], env, dataDir, git: fakeGit() });

  // Act
  const report = await run.flakeCheck("e2e/shop.e2e.js > no such test", 2);

  // Assert: one run of the whole file (no line), and the unknown reason names the test.
  assert.deepEqual(e2e.requests.map((r) => r.tests), [["e2e/shop.e2e.js"]]);
  for (const r of e2e.requests) {
    assert.equal(r.shuffleSeed, undefined);
    assert.equal(r.testNamePattern, undefined);
  }
  assert.equal(report.status, "unknown");
  assert.match(report.text, /no such test in e2e\/shop\.e2e\.js: no such test/);
});

test("explain expands a warning id from this process and from another process's saved file", async () => {
  // Arrange: a passing test that logged two console errors; one orchestrator runs, a second on the same folder never does (another process).
  const dataDir = tempDataDir();
  const logged: TestResult = { ...resultOf("cart logs errors", "passed"), runtime: [{ kind: "CONSOLE", text: "boom one" }, { kind: "CONSOLE", text: `boom two ${secret}` }] };
  const first = createOrchestrator({ root, adapters: [scripted(() => [logged]).adapter], env, dataDir, git: fakeGit() });
  const summary = await first.testChanges();
  const warning = summary.runtimeWarnings?.[0];
  assert.ok(warning, "the run reports the warning");
  assert.equal(summary.failed, 0, "a warning is never a failure");

  // Act
  const here = await first.explain(warning.id);
  const there = await createOrchestrator({ root, adapters: [], env, dataDir, git: fakeGit() }).explain(warning.id);

  // Assert: both processes get the full entry list, scrubbed, with the id and where it happened.
  for (const detail of [here, there]) {
    assert.ok("entries" in detail, "a warning detail, not unknown");
    assert.deepEqual(detail.entries.map((e) => e.split(" ").slice(0, 2).join(" ")), ["boom one", "boom two"]);
    assert.ok(detail.text.includes("boom one") && detail.text.includes("boom two") && detail.text.includes(warning.id));
    assert.ok(!JSON.stringify(detail).includes(secret), "scrubbed");
  }

  // Act: a later run with no warnings overwrites the saved file.
  const clean = createOrchestrator({ root, adapters: [scripted(() => [resultOf("cart ok", "passed")]).adapter], env, dataDir, git: fakeGit() });
  await clean.testChanges();

  // Assert: the old warning id is unknown, in memory and from the file.
  assert.ok("status" in (await clean.explain(warning.id)));
  assert.ok("status" in (await createOrchestrator({ root, adapters: [], env, dataDir, git: fakeGit() }).explain(warning.id)));
});

test("the console-error spec shows one CONSOLE line by default and is a FAIL with its own id under runtimeErrors fail", async () => {
  // Arrange: the shop replay holds a passing e2e spec that logged a console error; the S3 pinned test blocks a host and must stay clean.
  const shopName = "shop logs a console error while passing";

  // Act: the default (warn), then the same replay under fail.
  const warned = await shopOrchestrator({ dataDir: tempDir() }).run.testChanges();
  const failed = await shopOrchestrator({ dataDir: tempDir() }).run.testChanges({ controls: { runtimeErrors: "fail" } });

  // Assert (warn): exactly one CONSOLE line for the new spec, no failure for it, and none for the pinned test.
  assert.equal(warned.runtimeWarnings?.length, 1);
  assert.equal(warned.runtimeWarnings?.[0]?.kind, "CONSOLE");
  assert.equal(warned.runtimeWarnings?.[0]?.name, shopName);
  assert.equal(warned.text.split("\n").filter((l) => l.startsWith("CONSOLE ")).length, 1);
  assert.match(warned.text, /CONSOLE {2}e2e\/shop\.e2e\.js:31 shop logs a console error while passing \[w[0-9a-f]{8}\] 1 error: shop banner failed to load/);
  assert.ok(!warned.failures.some((f) => f.name === shopName), "a warning is not a failure");
  assert.ok(!warned.runtimeWarnings?.some((w) => w.name === "shop pinned browser environment"));

  // Assert (fail): the spec is a FAIL with its own id, distinct from the recorded failure, and carries the CONSOLE message.
  const own = failed.failures.find((f) => f.name === shopName);
  assert.ok(own, "the console error fails the test");
  assert.match(own.id, /^f[0-9a-f]{8}$/);
  assert.equal(failed.failures.filter((f) => f.id === own.id).length, 1);
  assert.equal(failed.failures.length, warned.failures.length + 1);
  assert.match(failed.text, /FAIL {2}e2e\/shop\.e2e\.js:31 shop logs a console error while passing \[f[0-9a-f]{8}\]/);
  assert.equal(failed.runtimeWarnings?.find((w) => w.name === shopName)?.failure, own.id, "the warning names the failure it explains");
});
