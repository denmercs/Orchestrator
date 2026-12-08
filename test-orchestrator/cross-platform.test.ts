import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, fakeGit, fakeMergeBase, root, tempDir } from "./fixtures/replay.ts";
import { historyStore } from "./history.ts";
import type { Platform, RunnerAdapter, TestResult } from "./types.ts";

// Eight passing unit tests, each on its own function, so no function the failing tests run counts as a shared utility.
const filler = Array.from({ length: 8 }, (_, i) => ({ name: `filler ${i} passes`, fn: `filler.js#fn${i}`, failed: false }));

// A fake unit adapter: one test per spec, each running one function.
function unitAdapter(specs: { name: string; fn: string; failed: boolean }[]): RunnerAdapter {
  return {
    name: "fake-unit",
    layer: "unit",
    detect: async () => true,
    run: async (request) => ({
      results: specs.map((s, i) => ({ file: "units.spec.js", line: i + 1, name: s.name, status: s.failed ? "failed" : "passed", durationMs: 1, ...(s.failed && { message: "expected 1, got 2" }) })),
      coverage: request.coverage ? specs.map((s, i) => ({ id: `units.spec.js > ${s.name}`, file: "units.spec.js", line: i + 1, functions: [s.fn] })) : undefined,
      durationMs: 1,
    }),
  };
}

// A fake web adapter: its test name carries the @flow: token, and it runs the given function.
function webAdapter(opts: { fn: string; failed: boolean }): RunnerAdapter {
  const name = "checkout works @flow:checkout";
  return {
    name: "fake-web",
    layer: "e2e",
    platforms: ["web"],
    detect: async () => true,
    run: async (request) => ({
      results: [{ file: "e2e/checkout.e2e.js", line: 3, name, status: opts.failed ? "failed" : "passed", platform: "web", durationMs: 1, ...(opts.failed && { message: "expected ok, got boom" }) }],
      coverage: request.coverage ? [{ id: `e2e/checkout.e2e.js > ${name}`, file: "e2e/checkout.e2e.js", line: 3, functions: [opts.fn] }] : undefined,
      durationMs: 1,
    }),
  };
}

// A fake mobile adapter: flow results carry `flow` and no coverage (an empty list, so the map is still built).
function mobileAdapter(failing: Platform[]): RunnerAdapter {
  return {
    name: "fake-mobile",
    layer: "e2e",
    platforms: ["ios", "android"],
    detect: async () => true,
    run: async (request) => ({
      results: (request.platforms ?? []).map((platform): TestResult => ({
        file: ".maestro/checkout.yaml", line: 1, name: `checkout [${platform}]`, flow: "checkout", platform,
        status: failing.includes(platform) ? "failed" : "passed", durationMs: 1, ...(failing.includes(platform) && { message: "expected done, got stuck" }),
      })),
      coverage: [],
      durationMs: 1,
    }),
  };
}

test("a unit failure, the web checkout failure running it and checkout failures on ios and android are one root cause with three high links", async () => {
  // Arrange: applyDiscount is not a shared utility; the unit test and the web checkout test both run it and fail, and so does checkout on both phones.
  const adapters = [
    unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: true }]),
    webAdapter({ fn: "cart.js#applyDiscount", failed: true }),
    mobileAdapter(["ios", "android"]),
  ];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["web", "ios", "android"] });

  // Assert: one root cause on the unit failure, with a high link for each of the three e2e failures; the phones carry the flow key and the web link's function.
  assert.equal(summary.failed, 4);
  assert.equal(summary.rootCauses.length, 1);
  const [cause] = summary.rootCauses;
  assert.equal(cause.failure, summary.failures.find((f) => f.file === "units.spec.js")?.id);
  assert.deepEqual(cause.links.map((l) => l.confidence), ["high", "high", "high"]);
  assert.equal(cause.links.filter((l) => l.flow === "checkout").length, 2);
  assert.ok(cause.links.every((l) => l.via.join() === "cart.js#applyDiscount"));
  // Assert: the text has one ROOT CAUSE block with three explains lines and no separate FAIL line for the e2e failures.
  const lines = summary.text.split("\n");
  assert.equal(lines.filter((l) => l.startsWith("ROOT CAUSE")).length, 1);
  assert.equal(lines.filter((l) => l.startsWith("  explains (high)")).length, 3);
  assert.equal(lines.filter((l) => l.startsWith("FAIL  ")).length, 1);
});

test("checkout failing on ios and android with no unit or web failure is one low root cause with no code link", async () => {
  // Arrange: all unit and web tests pass, so nothing links the two phone failures to code.
  const adapters = [
    unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: false }]),
    webAdapter({ fn: "cart.js#applyDiscount", failed: false }),
    mobileAdapter(["ios", "android"]),
  ];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["web", "ios", "android"] });

  // Assert: one root cause for the flow, anchored on the first phone failure, with the other as a low link and no functions.
  assert.equal(summary.failed, 2);
  assert.equal(summary.rootCauses.length, 1);
  const [cause] = summary.rootCauses;
  assert.equal(cause.flow, "checkout");
  assert.equal(cause.failure, summary.failures[0].id);
  assert.deepEqual(cause.functions, []);
  assert.deepEqual(cause.links, [{ failure: summary.failures[1].id, confidence: "low", via: [], flow: "checkout" }]);
  // Assert: the text has one flow ROOT CAUSE line, the anchor's own FAIL block and one explains line.
  const lines = summary.text.split("\n");
  assert.equal(lines.filter((l) => l === "ROOT CAUSE  flow checkout (no code link)").length, 1);
  assert.equal(lines.filter((l) => l.startsWith("FAIL  ")).length, 1);
  assert.equal(lines.filter((l) => l.startsWith("  explains (low)")).length, 1);
});

test("checkout failing only on android, passing on ios and web, prints a PLATFORM ONLY line above its FAIL block", async () => {
  // Arrange: nothing links the android failure to code, and the flow passed on the other two platforms.
  const adapters = [
    unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: false }]),
    mobileAdapter(["android"]),
    webAdapter({ fn: "cart.js#applyDiscount", failed: false }),
  ];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["web", "ios", "android"] });

  // Assert: one platform-only entry for the android failure, listing the platforms that passed, and no root cause.
  assert.equal(summary.failed, 1);
  assert.equal(summary.rootCauses.length, 0);
  assert.deepEqual(summary.platformOnly, [{ failure: summary.failures[0].id, flow: "checkout", platform: "android", passed: ["ios", "web"], notTested: [] }]);
  // Assert: the PLATFORM ONLY line is the line right above the FAIL block.
  const lines = summary.text.split("\n");
  const at = lines.indexOf("PLATFORM ONLY android  flow checkout (passed on ios, web)");
  assert.ok(at >= 0);
  assert.ok(lines[at + 1].startsWith("FAIL  "));
});

test("checkout failing on android while ios could not run it makes no platform-only claim and says so under the FAIL block", async () => {
  // Arrange: ios reports notTested (no device), web is not requested, so no platform passed the flow.
  const androidOnly: RunnerAdapter = { ...mobileAdapter(["android"]), run: async (request) => ({
    results: [{ file: ".maestro/checkout.yaml", line: 1, name: "checkout [android]", flow: "checkout", platform: "android", status: "failed", durationMs: 1, message: "expected done, got stuck" } satisfies TestResult],
    coverage: request.coverage ? [] : undefined,
    notTested: [{ platform: "ios", reason: "no device" }],
    durationMs: 1,
  }) };
  const adapters = [unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: false }]), androidOnly];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["ios", "android"] });

  // Assert: no platform-only claim, the note data is exposed, and the NOT TESTED line still prints.
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.platformOnly, []);
  assert.deepEqual(summary.notClaimed, [{ failure: summary.failures[0].id, flow: "checkout", platform: "android", notTested: ["ios"] }]);
  const lines = summary.text.split("\n");
  assert.ok(!lines.some((l) => l.startsWith("PLATFORM ONLY")));
  const at = lines.findIndex((l) => l.startsWith("FAIL  "));
  assert.equal(lines[at + 1].trim().startsWith("expected"), true);
  assert.equal(lines[at + 2], "flow checkout: ios not tested, no platform-only claim");
  assert.ok(lines.includes("NOT TESTED ios: no device"));
});

test("checkout failing only on web, passing on ios and android, prints PLATFORM ONLY web through the @flow: name token", async () => {
  // Arrange: the web failure runs a function no unit test fails on, and both phones pass the flow.
  const adapters = [
    unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: false }]),
    webAdapter({ fn: "cart.js#applyDiscount", failed: true }),
    mobileAdapter([]),
  ];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["web", "ios", "android"] });

  // Assert: the web failure is platform-only, and the line sits right above its FAIL block.
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.platformOnly, [{ failure: summary.failures[0].id, flow: "checkout", platform: "web", passed: ["ios", "android"], notTested: [] }]);
  const lines = summary.text.split("\n");
  const at = lines.indexOf("PLATFORM ONLY web  flow checkout (passed on ios, android)");
  assert.ok(at >= 0);
  assert.ok(lines[at + 1].startsWith("FAIL  "));
});

test("checkout failing on web, ios and android where web only links to the unit failure through a shared utility is one low root cause", async () => {
  // Arrange: util.js#shared is run by most mapped tests, so the web link is low; the phones fail the same flow.
  const sharedRuns = Array.from({ length: 4 }, (_, i) => ({ name: `shared ${i} passes`, fn: "util.js#shared", failed: false }));
  const adapters = [
    unitAdapter([...filler, ...sharedRuns, { name: "util fails", fn: "util.js#shared", failed: true }]),
    webAdapter({ fn: "util.js#shared", failed: true }),
    mobileAdapter(["ios", "android"]),
  ];

  // Act
  const summary = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ platforms: ["web", "ios", "android"] });

  // Assert: one root cause on the unit failure with three low links, so the flow does not split into two root causes.
  assert.equal(summary.failed, 4);
  assert.equal(summary.rootCauses.length, 1);
  const [cause] = summary.rootCauses;
  assert.equal(cause.failure, summary.failures.find((f) => f.file === "units.spec.js")?.id);
  assert.deepEqual(cause.links.map((l) => l.confidence), ["low", "low", "low"]);
  assert.equal(cause.links.filter((l) => l.flow === "checkout").length, 2);
  assert.equal(summary.text.split("\n").filter((l) => l.startsWith("ROOT CAUSE")).length, 1);
});

// The cycle-2 scenario again: a shared-code failure on unit, web and both phones.
const sharedCodeAdapters = () => [
  unitAdapter([...filler, { name: "discount applies", fn: "cart.js#applyDiscount", failed: true }]),
  webAdapter({ fn: "cart.js#applyDiscount", failed: true }),
  mobileAdapter(["ios", "android"]),
];
const allPlatforms = { platforms: ["web", "ios", "android"] as Platform[] };

// A history run at the merge base that holds the given failures.
function seedBase(dataDir: string, failureIds: string[]) {
  historyStore(dataDir).appendRun({ at: "2026-01-01T00:00:00.000Z", kind: "changes", commit: fakeMergeBase, codeHash: fakeMergeBase, base: "main", results: failureIds.map((failureId, i) => ({ testId: `t > ${i}`, status: "failed" as const, failureId })) });
}

test("a root cause whose four failures were all failing at the merge base ends [pre-existing] and tags every explains line", async () => {
  // Arrange: learn the failure ids from a throwaway run, then seed a run at the merge base holding all four.
  const ids = (await createOrchestrator({ root, dataDir: tempDir(), adapters: sharedCodeAdapters(), env, git: fakeGit() }).testChanges(allPlatforms)).failures.map((f) => f.id);
  const dataDir = tempDir();
  seedBase(dataDir, ids);

  // Act
  const summary = await createOrchestrator({ root, dataDir, adapters: sharedCodeAdapters(), env, git: fakeGit() }).testChanges(allPlatforms);

  // Assert: the ROOT CAUSE line and each of the three explains lines read [pre-existing]; nothing reads [new].
  const lines = summary.text.split("\n");
  assert.ok(lines.find((l) => l.startsWith("ROOT CAUSE"))?.endsWith(" [pre-existing]"));
  const explains = lines.filter((l) => l.startsWith("  explains (high)"));
  assert.equal(explains.length, 3);
  assert.ok(explains.every((l) => l.endsWith(" [pre-existing]")));
  assert.ok(!summary.text.includes("[new]"));
});

test("a root cause with one failure new since the merge base marks that explains line [new] and leaves the ROOT CAUSE line untagged", async () => {
  // Arrange: seed the merge base with every failure id except the android one.
  const first = (await createOrchestrator({ root, dataDir: tempDir(), adapters: sharedCodeAdapters(), env, git: fakeGit() }).testChanges(allPlatforms)).failures;
  const dataDir = tempDir();
  seedBase(dataDir, first.filter((f) => !f.name.includes("[android]")).map((f) => f.id));

  // Act
  const summary = await createOrchestrator({ root, dataDir, adapters: sharedCodeAdapters(), env, git: fakeGit() }).testChanges(allPlatforms);

  // Assert: only the android explains line is [new], and a mixed root cause carries no [pre-existing] tag.
  const lines = summary.text.split("\n");
  assert.ok(!lines.find((l) => l.startsWith("ROOT CAUSE"))?.endsWith(" [pre-existing]"));
  assert.ok(lines.find((l) => l.startsWith("  explains") && l.includes("[android]"))?.endsWith(" [new]"));
  assert.equal(lines.filter((l) => l.startsWith("  explains") && l.endsWith(" [pre-existing]")).length, 2);
});

test("the same failures with no baseline run at the merge base carry no [new] or [pre-existing] tag anywhere", async () => {
  // Arrange: git is wired, but history holds no run at the merge base.
  const dataDir = tempDir();

  // Act
  const summary = await createOrchestrator({ root, dataDir, adapters: sharedCodeAdapters(), env, git: fakeGit() }).testChanges(allPlatforms);

  // Assert: the root cause and its explains lines print, untagged.
  assert.equal(summary.text.split("\n").filter((l) => l.startsWith("  explains (high)")).length, 3);
  assert.ok(!summary.text.includes("[new]") && !summary.text.includes("[pre-existing]"));
});

test("a tight token budget still prints the PLATFORM ONLY line, the not-tested note and every failure id", async () => {
  // Arrange: three unit failures, plus android failing checkout (passes on web) and login (ran nowhere else), with ios not tested.
  const android: RunnerAdapter = {
    name: "fake-android",
    layer: "e2e",
    platforms: ["android"],
    detect: async () => true,
    run: async (request) => ({
      results: ["checkout", "login"].map((flow): TestResult => ({ file: `.maestro/${flow}.yaml`, line: 1, name: `${flow} [android]`, flow, platform: "android", status: "failed", durationMs: 1, message: "expected done, got stuck" })),
      coverage: request.coverage ? [] : undefined,
      notTested: [{ platform: "ios", reason: "no device" }],
      durationMs: 1,
    }),
  };
  const adapters = [
    unitAdapter([...filler, ...[1, 2, 3].map((n) => ({ name: `unit ${n} fails`, fn: `m${n}.js#f${n}`, failed: true }))]),
    webAdapter({ fn: "cart.js#applyDiscount", failed: false }),
    android,
  ];
  const options = { platforms: ["web", "ios", "android"] as Platform[] };
  const roomy = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges(options);

  // Act: the same run under a budget far below what the failures need.
  const tight = await createOrchestrator({ root, dataDir: tempDir(), adapters, env }).testChanges({ ...options, tokenBudget: 1 });

  // Assert: the budget really shortened the text, yet both flow lines and all five failure ids survive.
  assert.ok(tight.text.length < roomy.text.length);
  assert.ok(tight.text.includes("Over budget"));
  const lines = tight.text.split("\n");
  assert.ok(lines.includes("PLATFORM ONLY android  flow checkout (passed on web)"));
  assert.ok(lines.includes("flow login: ios not tested, no platform-only claim"));
  assert.equal(tight.failed, 5);
  for (const f of tight.failures) assert.ok(tight.text.includes(`[${f.id}]`), f.id);
});
