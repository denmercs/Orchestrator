import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { LoopHost } from "../../shared/loop-host";
import { gatesOf } from "../../shared/gates";
import { worktreeFingerprint } from "../turn-progress";
import { readStories, writeFrontmatter } from "../harness-layout";
import { nudgePrompt } from "../story-steps";
import { fixture, fakePaseo, loop, storyMeta, ended, stuckLoop, readCall, } from "../../test-support/initiative-loop-fixtures";

test("a turn that ends without the step's marker is nudged by the tick", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  await initiative.tick();

  assert.deepEqual(sent.map((item) => item.id), ["a1"]);
  assert.match(sent[0].text, /^It ended its turn without writing the step's marker\./);
  assert.equal(storyMeta(story).cause_tally, "idle:1");
});
const failingRun = {
  type: "tool_call",
  status: "completed",
  detail: { type: "shell", command: ".harness/bin/brief npm test", output: "brief: exit 1\nnot ok 1 - parses a turn\n# tests 5\n# fail 1" },
};

test("a parent turn that ticked a cycle resets its retries, so the tick nudges it instead of blocking", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents", cause_tally: "idle:2", ticked_cycles: 1 });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b\n- [ ] Cycle 3 — C: c\n",
    "utf8",
  );
  const { api, sent } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" } }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }));
  await initiative.tick();

  assert.deepEqual(sent.map((item) => item.id), ["a1"]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.cause_tally, meta.ticked_cycles], ["implementing", "idle:1", "2"]);
});

test("a turn that ended on a subagent call is waiting on it, not stalled", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2" });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  const subagent = { type: "tool_call", status: "running", detail: { type: "sub_agent", description: "Cycle 3" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall, subagent]));
  await initiative.tick();

  assert.deepEqual(sent, []);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.stalled, meta.cause_tally], ["implementing", undefined, "idle:2"]);
});

test("a subagent wait over 30 minutes is nudged as a stall; a fresh one is left alone", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  writeFrontmatter(story, { waiting_subagent_since: new Date(Date.now() - 5 * 60_000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, []);

  writeFrontmatter(story, { waiting_subagent_since: new Date(Date.now() - 31 * 60_000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("It waited on a subagent for over 30 minutes.") }]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.cause_tally, meta.waiting_subagent_since], ["idle:1", undefined]);
});

test("a Cycles list that starts over with fewer ticks still resets retries on its next tick", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents", cause_tally: "idle:2", ticked_cycles: 3 });
  const cycles = (ticks: string) =>
    writeFileSync(
      join(worktree, ".harness", "state.md"),
      `# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n${ticks}\n`,
      "utf8",
    );
  const { api } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" } }]);
  const initiative = loop();
  const subagent = { type: "tool_call", status: "running", detail: { type: "sub_agent" } };

  cycles("- [x] Cycle 1 — A: a\n- [ ] Cycle 2 — B: b");
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, subagent]));
  assert.deepEqual([storyMeta(story).ticked_cycles, storyMeta(story).cause_tally], ["1", "idle:2"]);

  cycles("- [x] Cycle 1 — A: a\n- [x] Cycle 2 — B: b");
  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, subagent]));
  assert.deepEqual([storyMeta(story).ticked_cycles, storyMeta(story).cause_tally], ["2", undefined]);
});

test("an Implement turn end with no edit at stuckTurns sends one stuck nudge, with no retry and no stall", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("You look stuck: no file edits in 3 turns.") }]);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.idle_turns, "3");
  assert.equal(meta.stalled, undefined);
});

test("three brief runs failing the same test in one turn send one stuck nudge naming it", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit, failingRun, failingRun, failingRun]));
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("You look stuck: parses a turn failed 3 test runs in a row with no code change between them.") }]);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "same-test-failing:1");
  assert.equal(meta.fail_runs, "3");
  assert.equal(meta.stalled, undefined);
});

test("a same-test-failing streak at the cap ends a turn by starting the read-only advisor", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "same-test-failing:2" });
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit, failingRun, failingRun, failingRun]));

  const advisor = created.find((agent) => agent.labels["loop-step"] === "advisor");
  assert.ok(advisor);
  assert.equal(advisor.labels["loop-story"], "S1");
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.ok(meta.advisor_agent);
});

test("an Implement turn that ends while its advisor looks sends nothing and leaves the story running", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { advisor_agent: "adv1", advised_at: new Date().toISOString() });
  const { api, sent, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  assert.deepEqual(sent, []);
  assert.deepEqual(created, []);
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.equal(meta.stalled, undefined);
});

test("a stuck nudge that can't be sent leaves the step stalled for the tick", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const failing: LoopHost = {
    ...api,
    sendToStep: async () => {
      throw new Error("daemon gone");
    },
  };

  await stuckLoop().onTurnEnded(failing, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.stalled, "You look stuck: no file edits in 3 turns.");
});
test("a third stuck turn end blocks the story as a stuck gate, after two evidence nudges", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const turn = () => initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
  await turn();
  await turn();
  assert.deepEqual([sent.length, storyMeta(story).cause_tally, storyMeta(story).status], [2, "idle:2", "implementing"]);
  await turn();

  assert.equal(sent.length, 2);
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.blocked_reason, "stuck: no file edits in 5 turns");
  assert.deepEqual([meta.block_kind, meta.block_cause, meta.cause_tally], ["stuck", "idle", "idle:2"]);
  const board = { repo: "r", initiative: "demo", state: { initiative: "Demo", epic: { id: "1" }, repoUrl: "", stories: readStories(join(dirname(story), "..")) } };
  const gates = gatesOf([board as unknown as Parameters<typeof gatesOf>[0][number]]);
  assert.deepEqual(gates.map((gate) => [gate.kind, gate.text]), [["stuck", "stuck: no file edits in 5 turns"]]);
});

test("a stuck block at a turn end records which signal fired", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 3, cause_tally: "idle:2" });
  const { api } = fakePaseo([{ id: "a1", labels }]);

  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));

  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.block_kind, meta.stuck_signal], ["blocked", "stuck", "idle"]);
});

test("a turn end with the idle signal acknowledged does not nudge on it", async () => {
  const run = async (ack: Record<string, string>) => {
    const { story, labels } = fixture("a1");
    writeFrontmatter(story, { idle_turns: 3, ...ack });
    const { api, sent } = fakePaseo([{ id: "a1", labels }]);
    await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, readCall]));
    return { sent, meta: storyMeta(story) };
  };

  const unacked = await run({});
  assert.equal(unacked.sent.length, 1);
  assert.equal(unacked.meta.cause_tally, "idle:1");

  const acked = await run({ stuck_ack: "idle" });
  assert.deepEqual(acked.sent, []);
  assert.deepEqual([acked.meta.status, acked.meta.cause_tally, acked.meta.stuck_signal], ["implementing", undefined, undefined]);
});

test("an edit after the nudge clears it instead of blocking", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 3, cause_tally: "idle:1" });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit]));

  assert.deepEqual(sent, []);
  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.equal(meta.cause_tally, undefined);
  assert.equal(meta.idle_turns, undefined);
});

test("on a projected history, an Implement turn with an edit resets idle_turns even though an older turn had none", async () => {
  // Arrange: Paseo returns the whole history, oldest first; the older turn only read, this turn edits
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };
  const timeline = [{ type: "user_message", text: "first" }, readCall, { type: "user_message", text: "this turn" }, edit];

  // Act
  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: this turn's edit clears the count, with no nudge
  assert.equal(storyMeta(story).idle_turns, undefined);
  assert.deepEqual(sent, []);
});

test("on a projected history, an older turn's edit does not hide that this Implement turn made none", async () => {
  // Arrange: the older turn edited, this turn only read
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { idle_turns: 2 });
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };
  const timeline = [{ type: "user_message", text: "first" }, edit, { type: "user_message", text: "this turn" }, readCall];

  // Act
  await stuckLoop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: the count goes up
  assert.equal(storyMeta(story).idle_turns, "3");
});

test("on a projected history whose last reply is the usage-limit notice, the story pauses", async () => {
  // Arrange: an older turn ended with an ordinary reply; this turn ends on the notice
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "user_message", text: "first" },
    { type: "assistant_message", text: "Cycle 1 done." },
    { type: "user_message", text: "this turn" },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
  ];

  // Act
  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: paused, not stalled
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());
  assert.equal(storyMeta(story).stalled, undefined);
});

test("on a projected history, an older turn that ended on the usage-limit notice does not pause this turn", async () => {
  // Arrange: the older turn hit the limit; this turn ends on an ordinary reply
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "user_message", text: "first" },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
    { type: "user_message", text: "this turn" },
    { type: "assistant_message", text: "Cycle 1 done." },
  ];

  // Act
  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  // Assert: not paused by the old notice
  assert.equal(storyMeta(story).paused_until, undefined);
});

test("a no-marker turn with no stuck evidence still stalls and counts a retry", async () => {
  const { story, labels } = fixture("a1");
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = stuckLoop();
  const edit = { type: "tool_call", status: "completed", detail: { type: "edit", filePath: "src/a.ts", newString: "x" } };

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "user_message" }, edit]));
  await initiative.tick();

  assert.equal(sent.length, 1);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.status, "implementing");
});

test("a turn you cancel is left alone", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "canceled", reason: "user" }));
  await initiative.tick();

  assert.equal(storyMeta(story).stalled, undefined);
  assert.deepEqual([sent, created], [[], []]);
});

// Writes one brief log of a failing test run into the worktree, as the brief wrapper would.
function failingLog(worktree: string, name: string, test: string) {
  mkdirSync(join(worktree, ".harness", "logs"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "logs", name), `brief: exit 1\nnot ok 1 - ${test}\n# tests 3\n# fail 1\n`, "utf8");
}

test("a running step whose turn has 3 failing test runs gets one steered nudge, and not another", async () => {
  const { worktree, story, labels } = fixture("a1");
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  const { api, sent } = fakePaseo([{ id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt } }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.match(sent[0].text, /You look stuck: .*parses a turn/);
  const meta = storyMeta(story);
  assert.equal(meta.cause_tally, "same-test-failing:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
  assert.equal(meta.mid_turn, "t1");
  assert.deepEqual([meta.backoff_until, meta.stalled, meta.status], [undefined, undefined, "implementing"]);
});

// Makes the fixture's worktree a git repo with one commit, so its fingerprint is real.
function gitWorktree(worktree: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(worktree, "a.txt"), "one\n", "utf8");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
}

function idleFixture(midTurn: string, minutesAgo: number, fingerprint?: string) {
  const fx = fixture("a1");
  gitWorktree(fx.worktree);
  const changed = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  writeFrontmatter(fx.story, {
    mid_turn: midTurn,
    mid_fingerprint: fingerprint ?? worktreeFingerprint(fx.worktree),
    mid_changed: changed,
    mid_nudged: "2026-10-11T09:00:00.000Z",
  });
  return { ...fx, changed };
}

const runningTurn = (labels: Record<string, string>) => [
  { id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt: new Date(Date.now() - 60_000).toISOString() } },
];

test("a running Implement turn with no file edits for 21 minutes gets one steered nudge", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.match(sent[0].text, /You look stuck: no file edits in 20 minutes/);
  const meta = storyMeta(fx.story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
});

test("a new turn id resets the mid-turn fields and sends no nudge, however old the stored change", async () => {
  const fx = idleFixture("t0", 60);
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.equal(meta.mid_turn, "t1");
  assert.equal(meta.mid_nudged, undefined);
  assert.equal(meta.cause_tally, undefined);
  // The fresh turn's first sight of the worktree starts its own idle clock.
  assert.equal(meta.mid_fingerprint, worktreeFingerprint(fx.worktree) ?? "");
  assert.ok(Date.now() - Date.parse(meta.mid_changed ?? "") < 60_000);
});

test("a fingerprint change within a turn records a new mid_changed without a nudge", async () => {
  const fx = idleFixture("t1", 60, "stale-fingerprint");
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.equal(meta.mid_fingerprint, worktreeFingerprint(fx.worktree) ?? "");
  assert.ok(Date.now() - Date.parse(meta.mid_changed ?? "") < 60_000);
});

test("evidence again after the mid-turn nudge blocks the story as stuck and interrupts the turn", async () => {
  const { worktree, story, labels } = fixture("a1");
  const nudged = new Date(Date.now() - 30_000).toISOString();
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: nudged, cause_tally: "same-test-failing:2", advised_for: "implement:1" });
  // Runs from before the nudge are old evidence; three newer failing runs are new.
  failingLog(worktree, "implement-2026-10-11T09-00-01.log", "old failure");
  utimesSync(join(worktree, ".harness", "logs", "implement-2026-10-11T09-00-01.log"), new Date(Date.now() - 50_000), new Date(Date.now() - 50_000));
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.match(meta.blocked_reason ?? "", /^stuck: .*parses a turn/);
  assert.equal(meta.block_kind, "stuck");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "interrupt" });
  assert.match(sent[0].text, /The loop blocked this story as stuck: .*stop and wait/);
});

test("a mid-turn stuck block records which signal fired, and an acknowledged signal does not block", async () => {
  const run = async (ack: Record<string, string>) => {
    const { worktree, story, labels } = fixture("a1");
    writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() - 30_000).toISOString(), cause_tally: "same-test-failing:2", advised_for: "implement:1", ...ack });
    for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
    const { api, sent } = fakePaseo(runningTurn(labels));
    const initiative = loop();
    initiative.rememberHost(api);
    await initiative.tick();
    return { sent, meta: storyMeta(story) };
  };

  const unacked = await run({});
  assert.deepEqual([unacked.meta.status, unacked.meta.stuck_signal], ["blocked", "mid-fail"]);

  const acked = await run({ stuck_ack: "fail-tests" });
  assert.equal(acked.sent.length, 0);
  assert.deepEqual([acked.meta.status, acked.meta.stuck_signal], ["implementing", undefined]);
});

test("runs from before the mid-turn nudge are not evidence again", async () => {
  const { worktree, story, labels } = fixture("a1");
  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() + 60_000).toISOString(), cause_tally: "same-test-failing:2" });
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a passing test run after the mid-turn nudge clears both nudge fields and sends nothing", async () => {
  const { worktree, story, labels } = fixture("a1");
  writeFrontmatter(story, { mid_turn: "t1", mid_nudged: new Date(Date.now() - 30_000).toISOString(), cause_tally: "same-test-failing:1" });
  mkdirSync(join(worktree, ".harness", "logs"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "logs", "implement-2026-10-11T10-00-01.log"), "brief: exit 0\n# tests 3\n# pass 3\n# fail 0\n", "utf8");
  const { api, sent } = fakePaseo(runningTurn(labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(story);
  assert.deepEqual([meta.cause_tally, meta.mid_nudged, meta.status], [undefined, undefined, "implementing"]);
});

test("a fingerprint change after the mid-turn nudge clears both nudge fields and sends nothing", async () => {
  const fx = idleFixture("t1", 60, "stale-fingerprint");
  writeFrontmatter(fx.story, { cause_tally: "idle:1" });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.cause_tally, meta.mid_nudged, meta.status], [undefined, undefined, "implementing"]);
});

test("idle evidence after a mid-turn nudge counts from the nudge, so it does not block on the next tick", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.equal(storyMeta(fx.story).status, "implementing");
  assert.ok(Date.now() - Date.parse(storyMeta(fx.story).mid_changed ?? "") < 60_000);
});

test("a turn with no start time counts runs from when the tick first saw it", async () => {
  const { worktree, labels } = fixture("a1");
  const old = new Date(Date.now() - 10 * 60_000);
  for (const stamp of ["01", "02", "03"]) {
    failingLog(worktree, `implement-2026-10-11T09-50-${stamp}.log`, "parses a turn");
    utimesSync(join(worktree, ".harness", "logs", `implement-2026-10-11T09-50-${stamp}.log`), old, old);
  }
  const { api, sent } = fakePaseo([{ id: "a1", labels, status: "running", activeTurn: { turnId: "t1", startedAt: null } }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);

  for (const stamp of ["01", "02", "03"]) failingLog(worktree, `implement-2026-10-11T10-00-${stamp}.log`, "parses a turn");
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
});

test("a steered nudge that fails to send still counts against the cause", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const baseSend = api.sendToStep.bind(api);
  api.sendToStep = async (id, text, options) => {
    if (options?.activeTurnBehavior === "steer") {
      sent.push({ id, text, options });
      throw new Error("agent busy");
    }
    return baseSend(id, text, options);
  };
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  const meta = storyMeta(fx.story);
  assert.equal(meta.cause_tally, "idle:1");
  assert.ok(Date.parse(meta.mid_nudged ?? ""));
  assert.equal(meta.status, "implementing");
});

test("a brief run still going keeps a 21-minute idle Implement turn from being nudged", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  mkdirSync(join(fx.worktree, ".harness", "logs"), { recursive: true });
  const marker = join(fx.worktree, ".harness", "logs", `implement-${process.pid}.running`);
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 21 * 60_000).toISOString() }), "utf8");
  const { api, sent } = fakePaseo(runningTurn(fx.labels));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);

  // Past the hour cap the run no longer excuses idleness.
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 61 * 60_000).toISOString() }), "utf8");
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /You look stuck: no file edits in 20 minutes/);
});

// A running turn whose timeline shows one shell call running since `minutesAgo`.
const runningCall = (labels: Record<string, string>, minutesAgo: number, command = "npm run typecheck") => [
  {
    ...runningTurn(labels)[0],
    timeline: [
      {
        turnId: "t1",
        timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        item: { type: "tool_call", status: "running", name: "Bash", detail: { type: "shell", command } },
      },
    ],
  },
];

test("a tool call still running, without brief, keeps a 21-minute idle Implement turn from being nudged", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningCall(fx.labels, 21));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 0);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).cause_tally], ["implementing", undefined]);
});

test("a tool call running over an hour interrupts with a counted idle nudge, then blocks on the third", async () => {
  const fx = idleFixture("t1", 61);
  writeFrontmatter(fx.story, { mid_nudged: null });
  const { api, sent } = fakePaseo(runningCall(fx.labels, 61));
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  // The first two interrupt the call with a nudge and count as idle; the story keeps running.
  assert.deepEqual(sent.map((item) => item.options), [{ activeTurnBehavior: "interrupt" }, { activeTurnBehavior: "interrupt" }]);
  assert.match(sent[0].text, /You look stuck: one command running over 60 minutes/);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).cause_tally], ["implementing", "idle:2"]);

  await initiative.tick();

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.block_kind, meta.block_cause, meta.blocked_reason], ["blocked", "stuck", "idle", "stuck: one command running over 60 minutes"]);
  assert.match(sent[2].text, /stuck: one command running over 60 minutes; stop and wait/);
});

test("a timeline that can't be read falls back to the brief marker and never blocks on its own", async () => {
  const fx = idleFixture("t1", 21);
  writeFrontmatter(fx.story, { mid_nudged: null });
  mkdirSync(join(fx.worktree, ".harness", "logs"), { recursive: true });
  const marker = join(fx.worktree, ".harness", "logs", `implement-${process.pid}.running`);
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 21 * 60_000).toISOString() }), "utf8");
  const agents = runningTurn(fx.labels).map((agent) => ({ ...agent, timeline: "fail" as const }));
  const { api, sent } = fakePaseo(agents);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(sent.length, 0);
  assert.equal(storyMeta(fx.story).status, "implementing");

  // Without the marker it is plain idleness again: one steered nudge, no block.
  rmSync(marker);
  await initiative.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "steer" });
  assert.equal(storyMeta(fx.story).status, "implementing");
});

test("gateStory reports the stuck signal and the pause reset", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, { stuck_signal: "idle", paused_until: "2026-10-11T20:20:00.000Z" });

  const gate = await loop().gateStory({ repo: root, initiative: "demo", storyId: "S1" });

  assert.equal(gate?.stuckSignal, "idle");
  assert.equal(gate?.pausedUntil, "2026-10-11T20:20:00.000Z");
  writeFrontmatter(story, { stuck_signal: null, paused_until: null });
  const bare = await loop().gateStory({ repo: root, initiative: "demo", storyId: "S1" });
  assert.deepEqual([bare?.stuckSignal, bare?.pausedUntil], [null, null]);
});

test("resumeStuck reopens a stuck story and acknowledges the signal that blocked it", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: stuck.",
    blocked_from: "implementing",
    block_kind: "stuck",
    stuck_signal: "fail-tests",
    idle_turns: 3,
    stuck_nudged: 1,
  });

  const result = await loop().resumeStuck({ repo: root, initiative: "demo", storyId: "S1" });

  assert.deepEqual(result, { error: null, signal: "fail-tests" });
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.block_kind, meta.blocked_reason, meta.idle_turns, meta.stuck_nudged, meta.stuck_ack, meta.stuck_signal],
    ["implementing", undefined, undefined, undefined, undefined, "fail-tests", undefined],
  );
});

test("resumeStuck refuses a story that isn't stuck, with its state, and leaves it alone", async () => {
  const { root, story } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  const running = readFileSync(story, "utf8");

  const notBlocked = await loop().resumeStuck(ref);
  assert.equal(notBlocked.signal, null);
  assert.match(notBlocked.error ?? "", /S1 is now implementing, not blocked/);
  assert.equal(readFileSync(story, "utf8"), running);

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "ci" });
  const blockedCi = readFileSync(story, "utf8");
  const wrongKind = await loop().resumeStuck(ref);
  assert.match(wrongKind.error ?? "", /S1 is blocked on ci, not stuck/);
  assert.equal(readFileSync(story, "utf8"), blockedCi);

  const missing = await loop().resumeStuck({ ...ref, storyId: "S9" });
  assert.ok(missing.error);
});

test("retryStep with stuckAck keeps the acknowledgement on the fresh step", async () => {
  const { root, story, labels } = fixture("a1");
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "stuck", stuck_signal: "idle" });
  const { api } = fakePaseo([{ id: "a1", labels, status: "closed" }]);

  const result = await loop().retryStep(api, { repo: root, initiative: "demo", storyId: "S1" }, { stuckAck: "idle" });

  assert.equal(result.ok, true);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.stuck_ack, meta.stuck_signal], ["implementing", "idle", undefined]);
});

test("retryStep with stuckOnly takes the ack from the story's stuck signal, and refuses a block that is no longer stuck", async () => {
  const { root, story, labels } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "ci", stuck_signal: "idle" });
  const { api } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const before = readFileSync(story, "utf8");

  const refused = await loop().retryStep(api, ref, { stuckOnly: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /S1 is blocked on ci, not stuck/);
  assert.equal(readFileSync(story, "utf8"), before);

  writeFrontmatter(story, { block_kind: "stuck" });
  const result = await loop().retryStep(api, ref, { stuckOnly: true });
  assert.equal(result.ok, true);
  assert.equal(storyMeta(story).stuck_ack, "idle");
});
