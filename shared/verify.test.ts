import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyStatusOf, type VerifyRun } from "./verify";

function run(over: Partial<VerifyRun> = {}): VerifyRun {
  return {
    sha: "abc1234def",
    tree: "t",
    ok: true,
    commands: [{ cmd: "npm test", exit: 0, ms: 0, tail: "" }],
    reason: null,
    scope: "off",
    storyId: "S1",
    trigger: "new-head",
    base: "origin/main",
    at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

test("a passed run is success with the summed command time", () => {
  // 4m 2s + 2m 10s = 6m 12s
  const commands = [
    { cmd: "npm run typecheck", exit: 0, ms: 242_000, tail: "" },
    { cmd: "npm test", exit: 0, ms: 130_000, tail: "" },
  ];
  assert.deepEqual(verifyStatusOf(run({ commands })), { state: "success", description: "passed in 6m 12s" });
});

test("a failing command is failure naming the command and its exit", () => {
  const commands = [
    { cmd: "npm run typecheck", exit: 0, ms: 1000, tail: "" },
    { cmd: "npm test", exit: 1, ms: 1000, tail: "boom" },
  ];
  assert.deepEqual(verifyStatusOf(run({ ok: false, commands })), { state: "failure", description: "npm test exited 1" });
});

test("a timed-out command says it timed out", () => {
  const commands = [{ cmd: "npm test", exit: null, ms: 600_000, tail: "" }];
  assert.deepEqual(verifyStatusOf(run({ ok: false, commands })), { state: "failure", description: "npm test timed out" });
});

test("a scope failure lists the files outside the plan", () => {
  const scope = { outOfScope: ["a.ts", "b.ts"], explained: [] };
  assert.deepEqual(verifyStatusOf(run({ ok: false, scope })), {
    state: "failure",
    description: "changed files outside its plan: a.ts, b.ts",
  });
});

test("a run where no command ran is error with the reason", () => {
  const result = verifyStatusOf(run({ ok: false, commands: [], reason: "no checkout" }));
  assert.deepEqual(result, { state: "error", description: "Verify couldn't run: no checkout" });
});

test("a couldn't-run result with no reason still says so", () => {
  assert.deepEqual(verifyStatusOf(run({ ok: false, commands: [], reason: null })), {
    state: "error",
    description: "Verify couldn't run: no reason recorded",
  });
});

test("passed durations round to whole seconds and never print 60s", () => {
  // Edge examples around the minute boundary
  const at = (ms: number) => verifyStatusOf(run({ commands: [{ cmd: "npm test", exit: 0, ms, tail: "" }] })).description;
  assert.equal(at(60_000), "passed in 1m 0s");
  assert.equal(at(400), "passed in 0s");
  assert.equal(at(59_500), "passed in 1m 0s");
});

test("for any duration the passed text is minutes and seconds with seconds under 60", () => {
  // Property: sweep a wide range of durations
  for (let ms = 0; ms < 10_000_000; ms += 7_919) {
    const text = verifyStatusOf(run({ commands: [{ cmd: "npm test", exit: 0, ms, tail: "" }] })).description;
    const match = /^passed in (?:(\d+)m )?(\d+)s$/.exec(text);
    assert.ok(match, text);
    assert.ok(Number(match[2]) < 60, text);
  }
});

test("descriptions are cut to 140 characters", () => {
  const scope = { outOfScope: Array.from({ length: 30 }, (_, i) => `src/some/long/path/file${i}.ts`), explained: [] };
  const long = verifyStatusOf(run({ ok: false, scope }));
  assert.equal(long.description.length, 140);
  assert.ok(long.description.startsWith("changed files outside its plan: src/some/long/path/file0.ts"));
  const err = verifyStatusOf(run({ ok: false, commands: [], reason: "x".repeat(300) }));
  assert.equal(err.description.length, 140);
});
