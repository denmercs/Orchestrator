import assert from "node:assert/strict";
import { test } from "node:test";
import { MID_TURN_IDLE_MS, RUN_CAP_MS, briefTestFailures, codeEditedAfter, midTurnCheck, runEdits, applyTestorch, stuckCheck, testRuns, testRunsWithEdits, toolRunningSince, type StuckCounters, type TestorchView, type TestRun } from "./stuck";
import type { ToolItem } from "./exploration";

const shell = (command: string, output: string): ToolItem => ({ type: "tool_call", status: "completed", detail: { type: "shell", command, output } });
const brief = (output: string) => shell(".harness/bin/brief npm test", `brief: exit 1 · 9 lines · full log .harness/logs/x.log\n${output}`);

test("briefTestFailures reads a raw log: TAP names, failing tests block, passing, and no summary", () => {
  const tap = ["not ok 3 - parses a turn", "not ok 3 - parses a turn", "# tests 5", "# fail 1"].join("\n");
  assert.deepEqual(briefTestFailures(tap), ["parses a turn"]);
  const block = ["✖ failing tests:", "✖ first one (1.2ms)", "ℹ tests 4", "ℹ fail 1"].join("\n");
  assert.deepEqual(briefTestFailures(block), ["first one"]);
  assert.deepEqual(briefTestFailures("# tests 5\n# pass 5\n# fail 0"), []);
  assert.equal(briefTestFailures("error TS2322: bad type"), null);
});

test("testRuns reads failing names from TAP not ok lines", () => {
  const output = ["not ok 3 - parses a turn", "  ---", "  error: boom", "  ...", "# tests 5", "# pass 4", "# fail 1"].join("\n");
  assert.deepEqual(testRuns([brief(output)]), [["parses a turn"]]);
});

test("testRuns reads failing names from the failing tests block", () => {
  const output = ["✖ failing tests:", "", "test at a.test.ts:1:1", "✖ first one (1.2ms)", "  AssertionError: x", "✖ second one (0.3ms)", "ℹ tests 4", "ℹ fail 2"].join("\n");
  assert.deepEqual(testRuns([brief(output)]), [["first one", "second one"]]);
});

test("testRuns reads a failing run whose tool call failed, from the error's content", () => {
  // Claude marks a non-zero exit as a failed tool call and puts the output on `error.content`.
  const item = {
    type: "tool_call",
    status: "failed",
    detail: { type: "shell", command: ".harness/bin/brief npm test" },
    error: { type: "tool_result", is_error: true, content: "Exit code 1\nbrief: exit 1\nnot ok 1 - parses a turn\n# tests 5\n# fail 1" },
  } as ToolItem;
  assert.deepEqual(testRuns([item]), [["parses a turn"]]);
});

test("testRuns gives [] for a passing run, one entry per run", () => {
  assert.deepEqual(testRuns([brief("# tests 5\n# pass 5\n# fail 0"), brief("ℹ tests 2\nℹ pass 2")]), [[], []]);
});

test("testRuns skips non-brief commands and brief runs with no test summary", () => {
  const failing = "not ok 1 - nope\n  ---\n  ...\n# tests 1\n# fail 1";
  assert.deepEqual(testRuns([shell("npm test", failing), brief("error TS2322: bad type"), { type: "assistant_message" }]), []);
});

const edit = (filePath: string): ToolItem => ({ type: "tool_call", status: "completed", detail: { type: "edit", filePath, newString: "x" } });
const read: ToolItem = { type: "tool_call", status: "completed", detail: { type: "read", filePath: "a.ts", content: "abc" } };
const fail = (...names: string[]) => brief([...names.map((n, i) => `not ok ${i + 1} - ${n}`), "# tests 5", "# fail 1"].join("\n"));

test("testRunsWithEdits flags each run with the code and test-side edits since the previous run", () => {
  // Arrange: three runs with edits between them.
  const pass = brief("# tests 5\n# pass 5\n# fail 0");
  const items = [
    edit("src/a.test.ts"), // before run 1: test edit
    fail("one"),
    edit("src/a.ts"), // between runs 1 and 2: code edit
    edit(".harness/state.md"), // .harness counts as test-side
    fail("one"),
    read,
    pass, // nothing edited since run 2
  ];
  // Act + Assert: each run carries only the edits since the one before it.
  assert.deepEqual(testRunsWithEdits(items), [
    { failures: ["one"], code: false, test: true, testFile: true },
    { failures: ["one"], code: true, test: true, testFile: false },
    { failures: [], code: false, test: false, testFile: false },
  ]);
  assert.deepEqual(testRuns(items), [["one"], ["one"], []]);
});
const pass = brief("# tests 5\n# pass 5\n# fail 0");
const zero: StuckCounters = { idle_turns: 0, fail_tests: [], fail_runs: 0, ceremony_turns: 0, fail_edits: "none" };
const opts = { step: "implement", subagents: false, stuckTurns: 3 };

test("stuckCheck counts idle turns on Implement and reaches evidence at stuckTurns", () => {
  let r = stuckCheck(zero, [read], opts);
  assert.equal(r.counters.idle_turns, 1);
  assert.equal(r.evidence, null);
  r = stuckCheck({ ...zero, idle_turns: 2 }, [read], opts);
  assert.equal(r.counters.idle_turns, 3);
  assert.equal(r.evidence, "no file edits in 3 turns");
});

test("stuckCheck resets idle turns on an edit outside .harness, not on a .harness edit", () => {
  const idle = { ...zero, idle_turns: 2 };
  assert.equal(stuckCheck(idle, [edit("src/a.ts")], opts).counters.idle_turns, 0);
  assert.equal(stuckCheck(idle, [edit("/w/.harness/state.md")], opts).counters.idle_turns, 3);
});

test("stuckCheck ignores idle turns off Implement and for subagent parents", () => {
  const idle = { ...zero, idle_turns: 5 };
  assert.deepEqual(stuckCheck(idle, [read], { ...opts, step: "plan" }).counters.idle_turns, 5);
  assert.equal(stuckCheck(idle, [read], { ...opts, step: "plan" }).evidence, null);
  const sub = stuckCheck(idle, [read], { ...opts, subagents: true });
  assert.equal(sub.counters.idle_turns, 5);
  assert.equal(sub.evidence, null);
});

test("stuckCheck intersects failing names across runs and reaches evidence at 3", () => {
  const r = stuckCheck(zero, [fail("a", "b"), fail("a"), fail("a", "c")], { ...opts, step: "plan" });
  assert.deepEqual(r.counters.fail_tests, ["a"]);
  assert.equal(r.counters.fail_runs, 3);
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("stuckCheck carries the streak across turns and names +N more", () => {
  const first = stuckCheck(zero, [fail("a", "b"), fail("a", "b")], { ...opts, step: "plan" });
  assert.equal(first.counters.fail_runs, 2);
  assert.equal(first.evidence, null);
  const second = stuckCheck(first.counters, [fail("b", "a")], { ...opts, step: "plan" });
  assert.equal(second.evidence, "a failed 3 test runs in a row with no code change between them (+1 more)");
});

test("stuckCheck restarts the streak on disjoint failures and resets on a pass", () => {
  const restarted = stuckCheck({ ...zero, fail_tests: ["a"], fail_runs: 2 }, [fail("z")], { ...opts, step: "plan" });
  assert.deepEqual(restarted.counters, { ...zero, fail_tests: ["z"], fail_runs: 1 });
  assert.equal(restarted.evidence, null);
  const passed = stuckCheck({ ...zero, fail_tests: ["a"], fail_runs: 2 }, [pass], { ...opts, step: "plan" });
  assert.deepEqual(passed.counters, zero);
});

test("stuckCheck names the failing test when both signals hold", () => {
  const r = stuckCheck({ ...zero, idle_turns: 2, fail_tests: ["a"], fail_runs: 2 }, [fail("a")], opts);
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("stuckCheck names ceremony turns before idle turns when a .harness-only turn trips both on Implement", () => {
  const r = stuckCheck({ ...zero, idle_turns: 2, ceremony_turns: 2 }, [edit("/w/.harness/state.md")], opts);
  assert.equal(r.evidence, "3 turns in a row edited only .harness files");
  assert.equal(stuckCheck({ ...zero, idle_turns: 2 }, [read], opts).evidence, "no file edits in 3 turns");
});

test("stuckCheck counts ceremony turns on .harness-only edits and blocks at stuckTurns", () => {
  const state = edit("/w/.harness/state.md");
  let r = stuckCheck(zero, [state], { ...opts, step: "review" });
  r = stuckCheck(r.counters, [state], { ...opts, step: "review" });
  assert.equal(r.counters.ceremony_turns, 2);
  assert.equal(r.evidence, null);
  r = stuckCheck(r.counters, [state], { ...opts, step: "review" });
  assert.equal(r.evidence, "3 turns in a row edited only .harness files");
});

test("stuckCheck ceremony skips turns with no edits and resets on a code or test edit", () => {
  const carried = { ...zero, ceremony_turns: 2 };
  assert.equal(stuckCheck(carried, [read], { ...opts, step: "review" }).counters.ceremony_turns, 2);
  assert.equal(stuckCheck(carried, [edit("src/a.ts")], { ...opts, step: "review" }).counters.ceremony_turns, 0);
  assert.equal(stuckCheck(carried, [edit("src/a.test.ts")], { ...opts, step: "review" }).counters.ceremony_turns, 0);
});

test("stuckCheck ceremony fires on review, implement and a seat off the loop's steps (QA, Ship) but not Plan or Diagnose", () => {
  const carried = { ...zero, ceremony_turns: 2 };
  const state = edit("/w/.harness/state.md");
  for (const step of ["review", "implement", null]) {
    assert.equal(stuckCheck(carried, [state], { ...opts, step }).evidence, "3 turns in a row edited only .harness files", String(step));
  }
  for (const step of ["plan", "diagnose"]) assert.equal(stuckCheck(carried, [state], { ...opts, step }).evidence, null, step);
});

test("stuckCheck names a failing streak whose runs saw only tests or .harness files change", () => {
  let r = stuckCheck(zero, [fail("a")], opts);
  r = stuckCheck(r.counters, [edit("/w/.harness/state.md"), fail("a")], opts);
  assert.equal(r.counters.fail_edits, "tests");
  r = stuckCheck(r.counters, [edit("test/helper.ts"), fail("a")], opts);
  assert.equal(r.evidence, "a failed 3 test runs in a row, and only tests or .harness files changed between them, not the code under test");
});

test("stuckCheck restarts the failing streak on a code edit, so red, code edit, red, red is not stuck", () => {
  const r = stuckCheck(zero, [fail("a"), edit("src/a.ts"), fail("a"), fail("a")], opts);
  assert.equal(r.counters.fail_runs, 2);
  assert.equal(r.counters.fail_edits, "none");
  assert.equal(r.evidence, null);
  // Across turns: a code edit before the first run of a turn restarts the carried streak too.
  let t = stuckCheck(zero, [fail("a"), fail("a")], opts);
  t = stuckCheck(t.counters, [edit("src/a.ts"), fail("a")], opts);
  assert.equal(t.counters.fail_runs, 1);
  assert.equal(t.evidence, null);
});

test("stuckCheck still names a streak of red runs with only test or .harness edits between them", () => {
  // Within one turn: red, test edit, red, harness edit, red.
  const r = stuckCheck(zero, [fail("a"), edit("src/a.test.ts"), fail("a"), edit(".harness/state.md"), fail("a")], opts);
  assert.equal(r.counters.fail_runs, 3);
  assert.equal(r.counters.fail_edits, "tests");
  assert.equal(r.evidence, "a failed 3 test runs in a row, and only tests or .harness files changed between them, not the code under test");
  // Across turns: the carried streak keeps the test-edit record, and a test edit before the next run adds to it.
  let t = stuckCheck(zero, [fail("a"), edit("src/a.test.ts"), fail("a")], opts);
  assert.equal(t.evidence, null);
  t = stuckCheck(t.counters, [edit("src/a.test.ts"), fail("a")], opts);
  assert.equal(t.counters.fail_runs, 3);
  assert.equal(t.counters.fail_edits, "tests");
  assert.equal(t.evidence, "a failed 3 test runs in a row, and only tests or .harness files changed between them, not the code under test");
});

test("stuckCheck does not count a fail-first run: test edit, red (new test), red, red is not stuck, one more red is", () => {
  // The first red follows a test file edit and shares no name with any streak: it holds the names but counts for nothing.
  const r = stuckCheck(zero, [edit("src/a.test.ts"), fail("a"), fail("a"), fail("a")], opts);
  assert.equal(r.counters.fail_runs, 2);
  assert.equal(r.evidence, null);
  // Across turns the pending names carry, and the next red still counts from there.
  const t = stuckCheck(r.counters, [fail("a")], opts);
  assert.equal(t.counters.fail_runs, 3);
  assert.equal(t.evidence, "a failed 3 test runs in a row with no code change between them");
  // A .harness edit alone is not a test file: that first red counts, so three reds are stuck.
  assert.equal(stuckCheck(zero, [edit(".harness/state.md"), fail("a"), fail("a"), fail("a")], opts).counters.fail_runs, 3);
  // A code edit alongside the test edit makes it an ordinary first run.
  assert.equal(stuckCheck(zero, [edit("src/a.test.ts"), edit("src/a.ts"), fail("a"), fail("a")], opts).counters.fail_runs, 2);
});

test("stuckCheck names red three times with no edits between the runs", () => {
  const r = stuckCheck(zero, [fail("a"), read, fail("a"), fail("a")], opts);
  assert.equal(r.counters.fail_runs, 3);
  assert.equal(r.counters.fail_edits, "none");
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("stuckCheck keeps a streak with no edits plain, restarts the edit record with the streak, and clears it on a pass", () => {
  const plain = stuckCheck(zero, [fail("a"), fail("a"), fail("a")], opts);
  assert.equal(plain.evidence, "a failed 3 test runs in a row with no code change between them");
  const coded = { ...zero, fail_tests: ["a"], fail_runs: 2, fail_edits: "code" as const };
  assert.equal(stuckCheck(coded, [edit("src/a.test.ts"), fail("z")], opts).counters.fail_edits, "none");
  assert.equal(stuckCheck(coded, [pass], opts).counters.fail_edits, "none");
});

test("stuckCheck restarts the edit record when the streak restarts inside one turn, even past its old length", () => {
  const coded = { ...zero, fail_tests: ["a"], fail_runs: 2, fail_edits: "code" as const };
  // A new failing name run three times is a longer streak than the carried one, but not the same one: the carried code edit is dropped.
  const renamed = stuckCheck(coded, [fail("z"), edit("src/a.test.ts"), fail("z"), edit("src/a.test.ts"), fail("z")], opts);
  assert.equal(renamed.counters.fail_runs, 3);
  assert.equal(renamed.counters.fail_edits, "tests");
  assert.equal(renamed.evidence, "z failed 3 test runs in a row, and only tests or .harness files changed between them, not the code under test");
  // A pass in the middle ends the old streak the same way.
  const passed = stuckCheck(coded, [fail("a"), pass, fail("a"), edit("src/a.test.ts"), fail("a"), fail("a")], opts);
  assert.equal(passed.counters.fail_runs, 3);
  assert.equal(passed.counters.fail_edits, "tests");
  // A streak that carries on keeps the code edit from an earlier turn.
  assert.equal(stuckCheck(coded, [edit("src/a.test.ts"), fail("a"), fail("a")], opts).counters.fail_edits, "code");
});

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const midOpts = { now: NOW, mid: { fingerprint: "f1", changed: iso(NOW - 60_000) }, step: "implement", subagents: false, testRunning: false, lastRunMs: null, toolRunningSinceMs: null };

test("midTurnCheck names a test failing in 3 runs, with +N more, and a passing last run is progress", () => {
  const r = midTurnCheck({ ...midOpts, runs: [["a", "b"], ["a"], ["b", "a"]], fingerprint: "f1" });
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
  assert.equal(r.progressed, false);
  const more = midTurnCheck({ ...midOpts, runs: [["a", "b"], ["a", "b"], ["b", "a"]], fingerprint: "f1" });
  assert.equal(more.evidence, "a failed 3 test runs in a row with no code change between them (+1 more)");
  const two = midTurnCheck({ ...midOpts, runs: [["a"], ["a"]], fingerprint: "f1" });
  assert.equal(two.evidence, null);
  const passed = midTurnCheck({ ...midOpts, runs: [["a"], ["a"], ["a"], []], fingerprint: "f1" });
  assert.equal(passed.evidence, null);
  assert.equal(passed.progressed, true);
});

test("midTurnCheck tracks the fingerprint: first sight, change, and unknown", () => {
  const first = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: { fingerprint: null, changed: null } });
  assert.deepEqual(first, { mid: { fingerprint: "f1", changed: iso(NOW) }, evidence: null, signal: null, progressed: false, interrupt: false });
  const edited = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f2" });
  assert.deepEqual(edited, { mid: { fingerprint: "f2", changed: iso(NOW) }, evidence: null, signal: null, progressed: true, interrupt: false });
  const unknown = midTurnCheck({ ...midOpts, runs: [], fingerprint: null, mid: { fingerprint: "f1", changed: iso(NOW - MID_TURN_IDLE_MS) } });
  assert.deepEqual(unknown.mid, { fingerprint: "f1", changed: iso(NOW - MID_TURN_IDLE_MS) });
  assert.equal(unknown.evidence, null);
});

test("midTurnCheck flags no edits after 20 minutes on Implement only, not for subagent parents", () => {
  assert.equal(MID_TURN_IDLE_MS, 20 * 60_000);
  const old = { fingerprint: "f1", changed: iso(NOW - MID_TURN_IDLE_MS) };
  const idle = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old });
  assert.equal(idle.evidence, "no file edits in 20 minutes");
  assert.deepEqual(idle.mid, old);
  const soon = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: { fingerprint: "f1", changed: iso(NOW - MID_TURN_IDLE_MS + 1) } });
  assert.equal(soon.evidence, null);
  assert.equal(midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, step: "review" }).evidence, null);
  const sub = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, subagents: true });
  assert.equal(sub.evidence, null);
  assert.deepEqual(sub.mid, old);
});

test("midTurnCheck names the failing test before idleness", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 2 * MID_TURN_IDLE_MS) };
  const r = midTurnCheck({ ...midOpts, runs: [["a"], ["a"], ["a"]], fingerprint: "f1", mid: old });
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("midTurnCheck keeps a failing streak as evidence when the worktree also changed", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 60_000) };
  const r = midTurnCheck({ ...midOpts, runs: [["a"], ["a"], ["a"]], fingerprint: "f2", mid: old });
  assert.equal(r.evidence, "a failed 3 test runs in a row with no code change between them");
  assert.equal(r.progressed, false);
  assert.deepEqual(r.mid, { fingerprint: "f2", changed: iso(NOW) });
});

test("midTurnCheck isn't idle while a brief run is going, and is again once it isn't", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 2 * MID_TURN_IDLE_MS) };
  const running = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, testRunning: true });
  assert.deepEqual(running, { mid: old, evidence: null, signal: null, progressed: false, interrupt: false });
  // A run past the cap reaches here as not running, so idleness counts again.
  const capped = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, testRunning: false });
  assert.equal(capped.evidence, "no file edits in 20 minutes");
});

test("midTurnCheck restarts the idle clock at the last finished run, pass or fail, without calling it progress", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 2 * MID_TURN_IDLE_MS) };
  const failed = midTurnCheck({ ...midOpts, runs: [["a"]], fingerprint: "f1", mid: old, lastRunMs: NOW - 60_000 });
  assert.deepEqual(failed, { mid: old, evidence: null, signal: null, progressed: false, interrupt: false });
  const passed = midTurnCheck({ ...midOpts, runs: [[]], fingerprint: "f1", mid: old, lastRunMs: NOW - 60_000 });
  assert.deepEqual([passed.evidence, passed.progressed], [null, true]);
  const stale = midTurnCheck({ ...midOpts, runs: [["a"]], fingerprint: "f1", mid: old, lastRunMs: NOW - MID_TURN_IDLE_MS });
  assert.equal(stale.evidence, "no file edits in 20 minutes");
});

test("toolRunningSince is the oldest running call in the turn, null when none", () => {
  const call = (status: string, timestamp: string, turnId?: string) => ({ item: { type: "tool_call", status }, timestamp, turnId });
  const entries = [
    call("completed", iso(NOW - 9_000), "t1"),
    call("running", iso(NOW - 5_000), "t1"),
    call("running", iso(NOW - 8_000), "t0"),
    call("running", iso(NOW - 3_000)),
    { item: { type: "assistant_message" }, timestamp: iso(NOW - 7_000), turnId: "t1" },
  ];
  assert.equal(toolRunningSince(entries, "t1"), NOW - 5_000);
  assert.equal(toolRunningSince([call("completed", iso(NOW), "t1"), call("canceled", iso(NOW), "t1")], "t1"), null);
  assert.equal(toolRunningSince([], "t1"), null);
});

test("midTurnCheck isn't idle while any tool call runs under the cap, and null leaves it as before", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 2 * MID_TURN_IDLE_MS) };
  const running = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, toolRunningSinceMs: NOW - RUN_CAP_MS + 1 });
  assert.deepEqual(running, { mid: old, evidence: null, signal: null, progressed: false, interrupt: false });
  const unknown = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, toolRunningSinceMs: null });
  assert.deepEqual([unknown.evidence, unknown.interrupt], ["no file edits in 20 minutes", false]);
  // A running call doesn't hide a test that keeps failing.
  const failing = midTurnCheck({ ...midOpts, runs: [["a"], ["a"], ["a"]], fingerprint: "f1", mid: old, toolRunningSinceMs: NOW - 60_000 });
  assert.deepEqual([failing.evidence, failing.interrupt], ["a failed 3 test runs in a row with no code change between them", false]);
});

test("midTurnCheck interrupts a call running past the cap, skipping the nudge, on Implement only", () => {
  assert.equal(RUN_CAP_MS, 60 * 60_000);
  const over = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", toolRunningSinceMs: NOW - RUN_CAP_MS });
  assert.deepEqual(over, { mid: midOpts.mid, evidence: "one command running over 60 minutes", signal: "long-run", progressed: false, interrupt: true });
  const review = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", step: "review", toolRunningSinceMs: NOW - RUN_CAP_MS });
  assert.deepEqual([review.evidence, review.interrupt], [null, false]);
  const sub = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", subagents: true, toolRunningSinceMs: NOW - RUN_CAP_MS });
  assert.deepEqual([sub.evidence, sub.interrupt], [null, false]);
});

test("stuckCheck returns the signal that fired, null with no evidence", () => {
  const state = edit("/w/.harness/state.md");
  assert.equal(stuckCheck(zero, [read], opts).signal, null);
  assert.equal(stuckCheck({ ...zero, idle_turns: 2 }, [read], opts).signal, "idle");
  assert.equal(stuckCheck({ ...zero, fail_tests: ["a"], fail_runs: 2 }, [fail("a")], opts).signal, "fail-tests");
  assert.equal(stuckCheck({ ...zero, ceremony_turns: 2 }, [state], { ...opts, step: "review" }).signal, "ceremony");
});

test("stuckCheck ack skips the acknowledged family and falls through to another signal", () => {
  const both = { ...zero, idle_turns: 2, fail_tests: ["a"], fail_runs: 2 };
  // Test failures and no edits both hold: the failing test is named first, then idle once its family is acked.
  assert.equal(stuckCheck(both, [fail("a")], opts).signal, "fail-tests");
  const failAcked = stuckCheck(both, [fail("a")], { ...opts, ack: "fail-tests" });
  assert.deepEqual([failAcked.signal, failAcked.evidence], ["idle", "no file edits in 3 turns"]);
  // The family covers the mid-turn name too.
  assert.equal(stuckCheck(both, [fail("a")], { ...opts, ack: "mid-fail" }).signal, "idle");
  // Idle acked (either name) leaves the failing test.
  assert.equal(stuckCheck(both, [fail("a")], { ...opts, ack: "idle" }).signal, "fail-tests");
  assert.equal(stuckCheck(both, [fail("a")], { ...opts, ack: "mid-idle" }).signal, "fail-tests");
  // Idle alone, acked: nothing left to say.
  const idleOnly = stuckCheck({ ...zero, idle_turns: 2 }, [read], { ...opts, ack: "idle" });
  assert.deepEqual([idleOnly.signal, idleOnly.evidence], [null, null]);
  // Ceremony acks only itself: an acked idle doesn't hide ceremony turns.
  const ceremony = { ...zero, ceremony_turns: 2, idle_turns: 2 };
  assert.equal(stuckCheck(ceremony, [edit("/w/.harness/state.md")], { ...opts, ack: "idle" }).signal, "ceremony");
  assert.equal(stuckCheck(ceremony, [edit("/w/.harness/state.md")], { ...opts, ack: "ceremony" }).signal, "idle");
});

test("midTurnCheck returns the signal that fired and ack skips its family", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 2 * MID_TURN_IDLE_MS) };
  const failing = { ...midOpts, runs: [["a"], ["a"], ["a"]], fingerprint: "f1", mid: old };
  assert.equal(midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1" }).signal, null);
  assert.equal(midTurnCheck(failing).signal, "mid-fail");
  // Failing and idle both hold: acking the test failures (by either name) falls through to idle.
  const failAcked = midTurnCheck({ ...failing, ack: "fail-tests" });
  assert.deepEqual([failAcked.signal, failAcked.evidence], ["mid-idle", "no file edits in 20 minutes"]);
  assert.equal(midTurnCheck({ ...failing, ack: "mid-fail" }).signal, "mid-idle");
  assert.equal(midTurnCheck({ ...failing, ack: "idle" }).signal, "mid-fail");
  // Idle alone, acked by its turn-end name: no evidence.
  const idleAcked = midTurnCheck({ ...midOpts, runs: [], fingerprint: "f1", mid: old, ack: "idle" });
  assert.deepEqual([idleAcked.signal, idleAcked.evidence], [null, null]);
  // A command past the cap is long-run, and only its own ack skips the cap.
  const over = { ...midOpts, runs: [], fingerprint: "f1", toolRunningSinceMs: NOW - RUN_CAP_MS };
  assert.deepEqual([midTurnCheck(over).signal, midTurnCheck(over).interrupt], ["long-run", true]);
  assert.equal(midTurnCheck({ ...over, ack: "idle" }).signal, "long-run");
  const capAcked = midTurnCheck({ ...over, ack: "long-run" });
  assert.deepEqual([capAcked.signal, capAcked.evidence, capAcked.interrupt], [null, null, false]);
});

test("stuckCheck evidence names the real run count, not the threshold", () => {
  // Arrange + Act: a streak already at 3 fails a fourth time.
  const four = stuckCheck({ ...zero, fail_tests: ["a"], fail_runs: 3 }, [fail("a")], opts);
  assert.equal(four.counters.fail_runs, 4);
  assert.equal(four.evidence, "a failed 4 test runs in a row with no code change between them");
  // The tests-only wording keeps the real count too.
  const tests = stuckCheck({ ...zero, fail_tests: ["a"], fail_runs: 3, fail_edits: "tests" }, [fail("a")], opts);
  assert.equal(tests.evidence, "a failed 4 test runs in a row, and only tests or .harness files changed between them, not the code under test");
});

test("midTurnCheck replays H6 through the disk path: fail-first, code, revert check and retries are not stuck", () => {
  // Arrange: logs as the brief wrapper writes them (red = failing names), and the changed files as
  // `changedFiles` returns them: one latest mtime per path, so the code file's earlier edits are gone.
  const logs = [
    { failures: ["a"], mtimeMs: 100 }, { failures: [], mtimeMs: 200 }, { failures: ["a"], mtimeMs: 300 },
    { failures: [], mtimeMs: 400 }, { failures: ["a"], mtimeMs: 500 }, { failures: ["a"], mtimeMs: 600 }, { failures: [], mtimeMs: 700 },
  ];
  const files = [{ path: "src/a.test.ts", mtimeMs: 50 }, { path: "src/a.ts", mtimeMs: 650 }];
  const check = (n: number) => {
    const runs = logs.slice(0, n);
    const lastRunMs = runs[runs.length - 1].mtimeMs;
    return midTurnCheck({ ...midOpts, runs: runEdits(runs, files, 0), codeSinceLastRun: codeEditedAfter(files, lastRunMs), lastRunMs, fingerprint: "f1" });
  };
  // Act + Assert: the last green is progress, and the red before it is not stuck.
  const green = check(7);
  assert.equal(green.evidence, null);
  assert.equal(green.progressed, true);
  const red = check(6);
  assert.equal(red.evidence, null);
  assert.equal(red.progressed, false);
});

test("midTurnCheck replays the H6 block shape: fail-first red, then two retries after code edits in one file", () => {
  // Arrange: a test edit at 50, then reds at 100/200/300 with src/a.ts edited before the retries (150, 250) and
  // once more at 350. `changedFiles` keeps only 350, so no run interval holds a code edit; only the pending
  // edit after the last run tells the loop the agent is iterating.
  const logs = [{ failures: ["a"], mtimeMs: 100 }, { failures: ["a"], mtimeMs: 200 }, { failures: ["a"], mtimeMs: 300 }];
  const files = [{ path: "src/a.test.ts", mtimeMs: 50 }, { path: "src/a.ts", mtimeMs: 350 }];
  // Act
  const r = midTurnCheck({ ...midOpts, runs: runEdits(logs, files, 0), codeSinceLastRun: codeEditedAfter(files, 300), lastRunMs: 300, fingerprint: "f1" });
  // Assert: three reds in a row, but not stuck: the first is a fail-first run and the pending code edit restarts the streak.
  assert.equal(r.evidence, null);
  // Without the code file the fail-first red holds at 0, so two counted reds are still under the threshold.
  const noEdit = midTurnCheck({ ...midOpts, runs: runEdits(logs, files.slice(0, 1), 0), lastRunMs: 300, fingerprint: "f1" });
  assert.equal(noEdit.evidence, null);
  // One more red with no edit after it reaches the threshold and blocks.
  const four = [...logs, { failures: ["a"], mtimeMs: 400 }];
  const blocked = midTurnCheck({ ...midOpts, runs: runEdits(four, files.slice(0, 1), 0), lastRunMs: 400, fingerprint: "f1" });
  assert.equal(blocked.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("midTurnCheck: edits to one file before each red don't block, even though only its latest mtime survives", () => {
  // Arrange: src/a.ts edited at 100/300/500 before reds at 200/400/600, then once more at 700 before the tick.
  // `changedFiles` keeps only 700, so no earlier run interval holds it.
  const logs = [{ failures: ["a"], mtimeMs: 200 }, { failures: ["a"], mtimeMs: 400 }, { failures: ["a"], mtimeMs: 600 }];
  const files = [{ path: "src/a.ts", mtimeMs: 700 }];
  // Act
  const r = midTurnCheck({ ...midOpts, runs: runEdits(logs, files, 0), codeSinceLastRun: codeEditedAfter(files, 600), lastRunMs: 600, fingerprint: "f1" });
  // Assert: the pending code edit restarts the streak; with no edit after the last run it still blocks.
  assert.equal(r.evidence, null);
  const still = midTurnCheck({ ...midOpts, runs: runEdits(logs, [], 0), codeSinceLastRun: codeEditedAfter([], 600), lastRunMs: 600, fingerprint: "f1" });
  assert.equal(still.evidence, "a failed 3 test runs in a row with no code change between them");
});

test("codeEditedAfter is true only for a non-test file changed after the given time", () => {
  // Arrange
  const files = [{ path: "src/a.test.ts", mtimeMs: 900 }, { path: "src/a.ts", mtimeMs: 500 }];
  // Act + Assert
  assert.equal(codeEditedAfter(files, 600), false);
  assert.equal(codeEditedAfter(files, 400), true);
  assert.equal(codeEditedAfter([], 0), false);
});

test("midTurnCheck gives the same evidence as stuckCheck for the same sequences, only the signal name differs", () => {
  // Arrange: the same sequences as tool items (turn end) and as run flags (mid-turn).
  const code: TestRun = { failures: ["a"], code: true, test: false };
  const tests: TestRun = { failures: ["a"], code: false, test: true, testFile: true };
  const bare: TestRun = { failures: ["a"], code: false, test: false };
  const cases: { items: ToolItem[]; runs: (TestRun | string[])[]; evidence: string | null }[] = [
    { items: [fail("a"), edit("src/a.ts"), fail("a"), fail("a")], runs: [bare, code, bare], evidence: null },
    { items: [fail("a"), fail("a"), fail("a")], runs: [["a"], ["a"], ["a"]], evidence: "a failed 3 test runs in a row with no code change between them" },
    {
      items: [fail("a"), edit("src/a.test.ts"), fail("a"), edit("src/a.test.ts"), fail("a")],
      runs: [bare, tests, tests],
      evidence: "a failed 3 test runs in a row, and only tests or .harness files changed between them, not the code under test",
    },
    { items: [edit("src/a.test.ts"), fail("a"), fail("a"), fail("a")], runs: [tests, bare, bare], evidence: null },
    { items: [edit("src/a.test.ts"), fail("a"), fail("a"), fail("a"), fail("a")], runs: [tests, bare, bare, bare], evidence: "a failed 3 test runs in a row with no code change between them" },
  ];
  // Act + Assert: both checks give the same evidence.
  for (const { items, runs, evidence } of cases) {
    const turnEnd = stuckCheck(zero, items, opts);
    const mid = midTurnCheck({ ...midOpts, runs, fingerprint: "f1" });
    assert.equal(turnEnd.evidence, evidence);
    assert.equal(mid.evidence, evidence);
    assert.equal(mid.signal, evidence === null ? null : "mid-fail");
  }
});

test("runEdits gives each run the edits whose mtime falls after the previous run and up to this one", () => {
  // Arrange: three runs and files edited around them.
  const runs = [{ failures: ["a"], mtimeMs: 200 }, { failures: [], mtimeMs: 300 }, { failures: ["a"], mtimeMs: 400 }];
  const files = [
    { path: "src/a.test.ts", mtimeMs: 150 },
    { path: "src/a.ts", mtimeMs: 250 },
    { path: "src/b.ts", mtimeMs: 300 },
    { path: "old.ts", mtimeMs: 100 },
    { path: "late.ts", mtimeMs: 500 },
  ];
  // Act + Assert: each run gets the files in its own interval.
  assert.deepEqual(runEdits(runs, files, 100), [
    { failures: ["a"], code: false, test: true, testFile: true },
    { failures: [], code: true, test: false, testFile: false },
    { failures: ["a"], code: false, test: false, testFile: false },
  ]);
  // A file at the window start is before the window, one at a run's own mtime belongs to that run.
  assert.deepEqual(runEdits([{ failures: ["a"], mtimeMs: 200 }], [{ path: "x.ts", mtimeMs: 100 }, { path: "y.ts", mtimeMs: 200 }], 100), [
    { failures: ["a"], code: true, test: false, testFile: false },
  ]);
  assert.deepEqual(runEdits([], files, 0), []);
});

test("applyTestorch drops flaky names, folds group names to the cause, matches bare names to file ids, and passes through with no view", () => {
  // Arrange: testorch ids are `<file> > <full name>`; brief names are bare.
  const view: TestorchView = {
    flaky: ["a.test.ts > suite > flaky one"],
    groups: [{ cause: "db is down", tests: ["b.test.ts > saves", "b.test.ts > loads"] }],
  };
  // Act + Assert
  assert.deepEqual(applyTestorch(["flaky one", "plain"], view), ["plain"]);
  assert.deepEqual(applyTestorch(["saves", "loads", "plain"], view), ["db is down", "plain"]);
  assert.deepEqual(applyTestorch(["a.test.ts > suite > flaky one"], view), []);
  assert.deepEqual(applyTestorch(["flaky one", "saves"], null), ["flaky one", "saves"]);
});

const counters0: StuckCounters = { idle_turns: 0, fail_tests: [], fail_runs: 0, ceremony_turns: 0, fail_edits: "none" };
const runOpts = { step: "implement", subagents: true, stuckTurns: 99 };
const flakyView: TestorchView = { flaky: ["a.test.ts > flaky one"], groups: [{ cause: "db is down", tests: ["b.test.ts > saves", "b.test.ts > loads"] }] };

test("stuckCheck does not count three reds of a flaky test, and a flaky-only run leaves the streak as it was", () => {
  // Arrange + Act: flaky only, three runs.
  const flaky = stuckCheck(counters0, [fail("flaky one"), fail("flaky one"), fail("flaky one")], { ...runOpts, testorch: flakyView });
  assert.equal(flaky.evidence, null);
  assert.equal(flaky.counters.fail_runs, 0);
  assert.deepEqual(flaky.counters.fail_tests, []);
  // A flaky-only run between two reds of a real test is skipped: two reds stay two.
  const mixed = stuckCheck(counters0, [fail("real"), fail("flaky one"), fail("real")], { ...runOpts, testorch: flakyView });
  assert.equal(mixed.counters.fail_runs, 2);
  // Without a view the same runs are three reds of "flaky one" and stuck.
  assert.match(stuckCheck(counters0, [fail("flaky one"), fail("flaky one"), fail("flaky one")], runOpts).evidence ?? "", /flaky one failed 3/);
});

test("stuckCheck keeps a code edit made before a flaky-only run: real, edit + flaky-only, real restarts at 1", () => {
  const items = [fail("real"), edit("src/a.ts"), fail("flaky one"), fail("real")];
  const r = stuckCheck(counters0, items, { ...runOpts, testorch: flakyView });
  assert.equal(r.counters.fail_runs, 1);
});

test("applyTestorch keeps a short name that only ends the words of another file's flaky test", () => {
  const view: TestorchView = { flaky: ["parser.test.ts > parser returns null"], groups: [] };
  assert.deepEqual(applyTestorch(["null"], view), ["null"]);
  assert.deepEqual(applyTestorch(["works"], { flaky: ["x.test.ts > it works"], groups: [] }), ["works"]);
  assert.deepEqual(applyTestorch(["parser returns null"], view), []);
});

test("stuckCheck names a shared root cause once over three reds", () => {
  const items = [fail("saves", "loads"), fail("saves", "loads"), fail("loads", "saves")];
  const { evidence } = stuckCheck(counters0, items, { ...runOpts, testorch: flakyView });
  assert.match(evidence ?? "", /^db is down failed 3 test runs in a row/);
  assert.doesNotMatch(evidence ?? "", /more\)/);
});

test("midTurnCheck: a flaky-only last run is not progress, and grouped names fold in the mid-fail evidence", () => {
  const mid = { fingerprint: null, changed: null };
  const base = { fingerprint: null, now: 0, mid, step: "implement", subagents: true, testRunning: false, lastRunMs: null, toolRunningSinceMs: null, testorch: flakyView };
  // The flaky-only run between reds is skipped: three reds of `real`. Without the view the streak would restart.
  const flaky = midTurnCheck({ ...base, runs: [["real"], ["real"], ["flaky one"], ["real"]] });
  assert.equal(flaky.signal, "mid-fail");
  assert.match(flaky.evidence ?? "", /^real failed 3 test runs/);
  const grouped = midTurnCheck({ ...base, runs: [["saves", "loads"], ["loads"], ["saves"]] });
  assert.equal(grouped.signal, "mid-fail");
  assert.match(grouped.evidence ?? "", /^db is down failed 3 test runs/);
  assert.doesNotMatch(grouped.evidence ?? "", /more\)/);
});
