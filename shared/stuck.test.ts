import assert from "node:assert/strict";
import { test } from "node:test";
import { MID_TURN_IDLE_MS, RUN_CAP_MS, briefTestFailures, midTurnCheck, stuckCheck, testRuns, toolRunningSince, type StuckCounters } from "./stuck";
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
  assert.equal(r.evidence, "a failed 3 test runs in a row");
});

test("stuckCheck carries the streak across turns and names +N more", () => {
  const first = stuckCheck(zero, [fail("a", "b"), fail("a", "b")], { ...opts, step: "plan" });
  assert.equal(first.counters.fail_runs, 2);
  assert.equal(first.evidence, null);
  const second = stuckCheck(first.counters, [fail("b", "a")], { ...opts, step: "plan" });
  assert.equal(second.evidence, "a failed 3 test runs in a row (+1 more)");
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
  assert.equal(r.evidence, "a failed 3 test runs in a row");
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

test("stuckCheck names a failing streak whose every turn edited only tests or .harness files", () => {
  let r = stuckCheck(zero, [edit("src/a.test.ts"), fail("a")], opts);
  r = stuckCheck(r.counters, [edit("/w/.harness/state.md"), fail("a")], opts);
  assert.equal(r.counters.fail_edits, "tests");
  r = stuckCheck(r.counters, [edit("test/helper.ts"), fail("a")], opts);
  assert.equal(r.evidence, "a failed 3 test runs in a row, and every turn edited only tests or .harness files, not the code under test");
});

test("stuckCheck keeps a failing streak plain when any turn edited the code under test", () => {
  let r = stuckCheck(zero, [edit("src/a.test.ts"), fail("a")], opts);
  r = stuckCheck(r.counters, [edit("src/a.ts"), fail("a")], opts);
  r = stuckCheck(r.counters, [edit("src/a.test.ts"), fail("a")], opts);
  assert.equal(r.counters.fail_edits, "code");
  assert.equal(r.evidence, "a failed 3 test runs in a row");
});

test("stuckCheck keeps a streak with no edits plain, restarts the edit record with the streak, and clears it on a pass", () => {
  const plain = stuckCheck(zero, [fail("a"), fail("a"), fail("a")], opts);
  assert.equal(plain.evidence, "a failed 3 test runs in a row");
  const coded = { ...zero, fail_tests: ["a"], fail_runs: 2, fail_edits: "code" as const };
  assert.equal(stuckCheck(coded, [edit("src/a.test.ts"), fail("z")], opts).counters.fail_edits, "tests");
  assert.equal(stuckCheck(coded, [pass], opts).counters.fail_edits, "none");
});

test("stuckCheck restarts the edit record when the streak restarts inside one turn, even past its old length", () => {
  const coded = { ...zero, fail_tests: ["a"], fail_runs: 2, fail_edits: "code" as const };
  // A new failing name run three times after a test-only edit is a longer streak than the carried one, but not the same one.
  const renamed = stuckCheck(coded, [edit("src/a.test.ts"), fail("z"), fail("z"), fail("z")], opts);
  assert.equal(renamed.counters.fail_runs, 3);
  assert.equal(renamed.counters.fail_edits, "tests");
  assert.equal(renamed.evidence, "z failed 3 test runs in a row, and every turn edited only tests or .harness files, not the code under test");
  // A pass in the middle ends the old streak the same way.
  const passed = stuckCheck(coded, [edit("src/a.test.ts"), fail("a"), pass, fail("a"), fail("a"), fail("a")], opts);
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
  assert.equal(r.evidence, "a failed 3 test runs in a row");
  assert.equal(r.progressed, false);
  const more = midTurnCheck({ ...midOpts, runs: [["a", "b"], ["a", "b"], ["b", "a"]], fingerprint: "f1" });
  assert.equal(more.evidence, "a failed 3 test runs in a row (+1 more)");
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
  assert.equal(r.evidence, "a failed 3 test runs in a row");
});

test("midTurnCheck keeps a failing streak as evidence when the worktree also changed", () => {
  const old = { fingerprint: "f1", changed: iso(NOW - 60_000) };
  const r = midTurnCheck({ ...midOpts, runs: [["a"], ["a"], ["a"]], fingerprint: "f2", mid: old });
  assert.equal(r.evidence, "a failed 3 test runs in a row");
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
  assert.deepEqual([failing.evidence, failing.interrupt], ["a failed 3 test runs in a row", false]);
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
