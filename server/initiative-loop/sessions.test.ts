import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type { LoopHost } from "../../shared/loop-host";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { readMarker } from "../../shared/story-method";
import { writeFrontmatter } from "../harness-layout";
import { RESTART_LINE, createInitiativeLoop, type Agent, fixture, fakePaseo, noExtras, loop, storyMeta, } from "../../test-support/initiative-loop-fixtures";

test("with the loop and the factory tick both running, an adopted story's dead builder is replaced once by the tick only", async () => {
  const { root, story, worktree } = fixture("gone");
  const factoryHome = join(root, ".harness", "factory");
  const slice = join(factoryHome, "missions", "m1", "slices", "s1");
  mkdirSync(slice, { recursive: true });
  writeFileSync(join(factoryHome, "project.md"), "Ship.\n");
  writeFileSync(join(factoryHome, "missions", "m1", "mission.md"), "Land one slice.\n");
  writeFileSync(join(slice, "spec.md"), "Build it.\n");
  writeFileSync(
    join(slice, "state.md"),
    `---\nphase: build\nrun: on\nseat: builder\nagent: gone\nattempt: 1\nworktree: ${worktree}\nstory: ${resolve(story)}\n---\n`,
    "utf8",
  );

  const factoryCreated: { cwd: string; prompt: string }[] = [];
  const known: Record<string, { status: string }> = {};
  const { api, created } = fakePaseo([]);
  const tickPaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (known[id]) return { agent: known[id] };
          const session = await api.refreshSession(id);
          return session ? { agent: session } : null;
        },
      }),
      create: async (request: { cwd: string; prompt: string }) => {
        factoryCreated.push({ cwd: request.cwd, prompt: request.prompt });
        const id = `builder-${factoryCreated.length}`;
        known[id] = { status: "running" };
        return { id };
      },
    },
  };
  const initiative = loop();
  initiative.rememberHost(api);
  const { runFactoryTick } = await import("../factory-tick");

  await Promise.all([initiative.tick(), runFactoryTick(root, tickPaseo)]);
  await initiative.tick();
  assert.equal(factoryCreated.length, 1);
  await runFactoryTick(root, tickPaseo);

  assert.equal(created.length, 0, "the loop must not replace a story the factory owns");
  assert.equal(factoryCreated.length, 1);
  assert.equal(factoryCreated[0].cwd, worktree);
  assert.match(factoryCreated[0].prompt, /Build it\./);
});

test("a closed session is replaced by a fresh one on the same step that resumes from state.md", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-attempt"]]),
    [["implement", "1", "1"]],
  );
  assert.ok(created[0].prompt?.endsWith(`\n\n${RESTART_LINE}`), created[0].prompt);
  assert.deepEqual(sent, []);
  assert.equal(storyMeta(story).agent, "n1");
  assert.equal(storyMeta(story).cause_tally, "session-died:1");
});

test("a session Paseo no longer knows is replaced too", async () => {
  const { story } = fixture("gone");
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(story).agent, "n1");
});

// Bad reads of a live session: from the second read on (the tick's reconcile reads first), refreshSession
// answers the scripted `bad` answers in turn, then the real record. `calls()` counts every refreshSession
// and listStepAgents call, so a test can prove the bad read reached supervise and its confirmation: if the
// reads moved, supervise would stop at the real `running` read and the counts would come out smaller.
function badReads(api: LoopHost, bad: Array<Awaited<ReturnType<LoopHost["refreshSession"]>>>, listFails = false) {
  const real = api.refreshSession;
  const realList = api.listStepAgents;
  const counts = { reads: 0, lists: 0 };
  api.refreshSession = async (id) => {
    const n = counts.reads++;
    return n >= 1 && n <= bad.length ? bad[n - 1] : real(id);
  };
  api.listStepAgents = async () => {
    counts.lists++;
    if (listFails) throw new Error("list failed");
    return realList();
  };
  return { calls: () => ({ ...counts }) };
}

test("a running session read as gone once spends no retry and starts no agent", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [null]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).agent, "a1");
  assert.equal(storyMeta(story).cause_tally, undefined);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a running session read once as a stale closed record spends no retry and starts no agent", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [{ id: "a1", labels, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).agent, "a1");
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a story at its last retry is not blocked by one read of its live session as gone", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const bad = badReads(api, [null]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(bad.calls(), { reads: 3, lists: 0 });
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "implementing");
  assert.equal(storyMeta(story).cause_tally, "idle:2");
});

test("two empty reads of a session the host lists as running spend no retry and start no agent", async () => {
  // Why: the list is the second witness; without it two bad reads in a row would count as a death.
  for (const status of ["running", "idle"]) {
    const { story, labels } = fixture("a1");
    const { api, created, sent } = fakePaseo([{ id: "a1", labels, status }]);
    const bad = badReads(api, [null, null]);
    const initiative = loop();
    initiative.rememberHost(api);

    await initiative.tick();

    assert.deepEqual(bad.calls(), { reads: 3, lists: 1 }, status);
    assert.deepEqual([sent, created], [[], []], status);
    assert.equal(storyMeta(story).agent, "a1", status);
    assert.equal(storyMeta(story).cause_tally, undefined, status);
  }
});

test("a confirming read the host can't answer, or an agent list that fails, leaves the step alone", async () => {
  // Why: undefined and a throw say nothing about the session, so they must mean "ask again next tick".
  type Calls = { reads: number; lists: number };
  const cases: Array<[string, (api: LoopHost) => { calls: () => Calls }, Calls]> = [
    ["undefined second read", (api) => badReads(api, [null, undefined]), { reads: 3, lists: 0 }],
    ["failing list", (api) => badReads(api, [null, null], true), { reads: 3, lists: 1 }],
  ];
  for (const [name, arrange, expected] of cases) {
    const { story } = fixture("a1");
    const { api, created, sent } = fakePaseo([]);
    const bad = arrange(api);
    const initiative = loop();
    initiative.rememberHost(api);

    await initiative.tick();

    assert.deepEqual(bad.calls(), expected, name);
    assert.deepEqual([sent, created], [[], []], name);
    assert.equal(storyMeta(story).agent, "a1", name);
    assert.equal(storyMeta(story).cause_tally, undefined, name);
  }
});

// A story that spent its retries and then moves on: the new step, round or cycle starts with none of them.
test("a story at retries 2 starts Review, a second Implement round and the next cycle with retries cleared", async () => {
  const subagentsOff = () =>
    createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }), async () => FALLBACK_AGENT_CONFIG, noExtras);
  const done = async (
    frontmatter: Record<string, string | number | null>,
    state: string,
    labels: Record<string, string>,
    initiative: ReturnType<typeof loop>,
  ) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { cause_tally: "idle:2", ...frontmatter });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
    writeFileSync(join(fx.worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${state}\n`, "utf8");
    const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, ...labels } }]);
    await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    return { created, meta: storyMeta(fx.story) };
  };

  // Arrange + act: each move starts a new agent from a story that already spent 2 retries.
  const review = await done({}, "implement-done", {}, loop());
  const round2 = await done(
    { status: "reviewing", step: "review" },
    "review-done\n\n## Review findings\n- [x] blocking: a.ts:1 — off by one — use <=\n- [ ] non-blocking: b.ts:2 — unclear name — rename",
    { "loop-step": "review" },
    loop(),
  );
  const cycle2 = await done(
    { cycle: 1 },
    "implement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once",
    { "loop-cycle": "1" },
    subagentsOff(),
  );

  // Assert: the right step started, and its story carries no retries.
  assert.deepEqual(review.created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.deepEqual(round2.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["implement", "2"]]);
  assert.deepEqual(cycle2.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-cycle"]]), [["implement", "2"]]);
  assert.deepEqual([review.meta.cause_tally, round2.meta.cause_tally, cycle2.meta.cause_tally], [undefined, undefined, undefined]);
});

test("a compact hand-over between two ticks never reads as gone: no new agent, no retry", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent, live } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  // The compactor archives a1 and f1 takes over with the same loop labels, between two ticks.
  live.splice(0, live.length, { id: "f1", labels: { ...labels, "context-from": "a1" }, status: "running" });
  await initiative.handOver(labels, "a1", "f1");
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.agent, meta.status, meta.cause_tally, meta.blocked_reason], ["f1", "implementing", undefined, undefined]);
});

// Both reads dead and the agent not listed live: a real death restarts once, then blocks at maxRetries.
const deaths: Array<[string, (labels: Record<string, string>) => Agent[]]> = [
  ["archived", (labels) => [{ id: "a1", labels, status: "idle", archivedAt: "2026-11-01T00:00:00Z" }]],
  ["closed", (labels) => [{ id: "a1", labels, status: "closed" }]],
  ["errored with no message", (labels) => [{ id: "a1", labels, status: "error" }]],
  ["missing", () => []],
];
for (const [death, agents] of deaths) {
  test(`a ${death} session restarts with attempt 1, then blocks at maxRetries with the same reason`, async () => {
    const restart = fixture("a1");
    const first = fakePaseo(agents(restart.labels));
    const initiative = loop();
    initiative.rememberHost(first.api);

    await initiative.tick();

    assert.deepEqual(first.created.map((agent) => agent.labels["loop-attempt"]), ["1"]);
    assert.equal(storyMeta(restart.story).cause_tally, "session-died:1");

    const spent = fixture("a1");
    writeFrontmatter(spent.story, { cause_tally: "session-died:2" });
    const second = fakePaseo(agents(spent.labels));
    const blocking = loop();
    blocking.rememberHost(second.api);

    await blocking.tick();

    assert.deepEqual([second.sent, second.created], [[], []]);
    assert.equal(storyMeta(spent.story).status, "blocked");
    assert.equal(storyMeta(spent.story).blocked_reason, "Implement: Its session is gone.");
    assert.equal(storyMeta(spent.story).block_cause, "session-died");
  });
}

test("past maxRetries the story blocks with the reason instead of retrying", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "session-died:2" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "error", lastError: "provider crashed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Implement: Its session failed: provider crashed.");
  assert.equal(storyMeta(story).blocked_from, "implementing");
});

test("a step blocked by the retry limit that then writes implement-done is resumed, committed and moved to Review", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Implement: Its last turn failed: rate limited");
  assert.equal(storyMeta(story).block_kind, "step");

  // The session was still working: its answer lands after the loop gave up.
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  assert.equal(git("log", "--format=%s"), "Demo story");
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.cause_tally, meta.stalled, meta.block_kind],
    ["reviewing", undefined, undefined, undefined, undefined, undefined],
  );
  const text = readFileSync(story, "utf8");
  assert.match(text, /### Blocked \(resolved: Implement finished\)\n- Implement: Its last turn failed/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("review-done resolves an open Review block in the story's Outcome", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
  writeFileSync(fx.story, `${readFileSync(fx.story, "utf8")}\n## Outcome\n\n### Blocked\n- Review: Its session is gone. Gave up after 2 retries.\n`, "utf8");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "main");
  git("checkout", "-q", "-b", "feature/s1");
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-done\n", "utf8");
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "review" } }]);

  await loop().onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);

  const text = readFileSync(fx.story, "utf8");
  assert.match(text, /### Blocked \(resolved: Review finished\)\n- Review: Its session is gone/);
  assert.doesNotMatch(text, /### Blocked\n/);
});

test("a given-up block stays blocked when state.md holds no answer from the step", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  const reason = storyMeta(story).blocked_reason;
  for (const status of ["", "something-else"]) {
    writeFileSync(join(worktree, ".harness", "state.md"), `# S1 — Demo story\n\n## Status\n${status}\n`, "utf8");
    await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
    await initiative.tick();

    assert.deepEqual([sent, created], [[], []]);
    assert.deepEqual([storyMeta(story).status, storyMeta(story).blocked_reason], ["blocked", reason], `marker "${status}"`);
  }
});

test("a permission block with implement-done in state.md stays blocked through a turn end and a tick", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", stalled: "Its last turn failed: rate limited" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  // First a retry-limit block, then reset by hand with its kind left behind.
  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");
  writeFrontmatter(story, { status: "implementing", blocked_reason: null, blocked_from: null, cause_tally: null, stalled: null });

  const request = { name: "Bash", title: "Run npm install" };
  await initiative.onPermissionRequested(api, { agentId: "a1", request } as never);
  const reason = "Waiting on permission: Run npm install. Answer it in the session.";
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, reason);
  assert.equal(storyMeta(story).block_kind, undefined, "a permission block clears the retry-limit kind");

  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, { agentId: "a1", outcome: { kind: "completed" } } as never);
  await initiative.tick();

  assert.equal(git("rev-list", "--all"), "", "nothing was committed");
  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, reason);
});

test("a running session, or a Paseo that doesn't answer, is left alone", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "Its last turn failed: boom" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  const silent = fakePaseo([]);
  silent.api.refreshSession = async () => {
    throw new Error("daemon unreachable");
  };
  initiative.rememberHost(silent.api);
  await initiative.tick();

  assert.deepEqual([sent, created, silent.sent, silent.created], [[], [], [], []]);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a permission request blocks the story and keeps its slot; answering it puts the story back", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }, { id: "other", labels: { ...labels, "loop-step": "review" } }]);
  const initiative = loop();
  const request = { name: "Bash", title: "Run npm install" };

  await initiative.onPermissionRequested(api, { agentId: "other", request } as never);
  assert.equal(storyMeta(story).status, "implementing", "only the story's current session counts");

  // A ready second story: with one slot, it must wait while S1's session is still open.
  writeFileSync(join(dirname(story), "02-next.md"), "---\nid: S2\ntitle: Next\nstatus: todo\n---\n", "utf8");
  await initiative.onPermissionRequested(api, { agentId: "a1", request } as never);
  await initiative.tick();
  assert.equal(storyMeta(join(dirname(story), "02-next.md")).status, "todo", "S2 was picked up while S1 held the slot");
  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).blocked_reason, "Waiting on permission: Run npm install. Answer it in the session.");
  assert.equal(storyMeta(story).waiting_on, "permission");

  await initiative.onPermissionResolved(api, { agentId: "a1" } as never);
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.blocked_reason, meta.blocked_from, meta.waiting_on],
    ["implementing", undefined, undefined, undefined],
  );
});

test("a dead subagent-cycles parent comes back as a parent with only the open cycles", async () => {
  const { story, worktree, labels } = fixture("a1");
  writeFrontmatter(story, { cycles: "subagents" });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...labels, "loop-cycles": "subagents" }, status: "closed" }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-cycles"], agent.labels["loop-attempt"], agent.labels["loop-cycle"]]),
    [["subagents", "1", undefined]],
  );
  assert.match(created[0].prompt ?? "", /Cycle 2 — Warns/);
  assert.doesNotMatch(created[0].prompt ?? "", /Cycle 1 — Reads/);
  assert.equal(storyMeta(story).cycles, "subagents");
});

test("retryStep starts one fresh session for a blocked story's step, round and cycle, and clears the block", async () => {
  const { root, worktree, story, labels } = fixture("a1");
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Cycles\n\n- [x] Cycle 1 — First\n- [ ] Cycle 2 — Second\n\n## Status\nimplement-blocked\n",
    "utf8",
  );
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: Its session is gone. Gave up after 2 retries.",
    blocked_from: "implementing",
    block_kind: "step",
    block_cause: "session-died",
    waiting_on: "permission",
    stalled: "Its last turn failed: boom",
    cause_tally: "session-died:2",
    round: 2,
    cycle: 2,
  });
  // The earlier session for the same step, round and cycle is closed, not gone.
  const { api, created } = fakePaseo([
    { id: "a1", labels: { ...labels, "loop-round": "2", "loop-cycle": "2" }, status: "closed" },
  ]);
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const result = await initiative.retryStep(api, ref);

  assert.deepEqual(result, { ok: true, error: null, agentId: "n1" });
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-cycle"]]),
    [["implement", "2", "2"]],
  );
  assert.ok(created[0].labels["loop-retry"], "a fresh retry carries a loop-retry label");
  const meta = storyMeta(story);
  assert.deepEqual(
    [meta.status, meta.agent, meta.blocked_reason, meta.blocked_from, meta.block_kind, meta.waiting_on, meta.stalled, meta.cause_tally],
    ["implementing", "n1", undefined, undefined, undefined, undefined, undefined, undefined],
  );
  assert.equal(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker, "implement-running");
});

test("retryStep refuses a story that isn't blocked, has no step, or isn't there, and leaves it alone", async () => {
  const { root, story } = fixture("a1");
  const { api, created } = fakePaseo([]);
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const running = readFileSync(story, "utf8");
  const notBlocked = await initiative.retryStep(api, ref);
  assert.equal(notBlocked.ok, false);
  assert.equal(notBlocked.agentId, null);
  assert.equal(readFileSync(story, "utf8"), running);

  writeFrontmatter(story, { status: "blocked", blocked_reason: "Could not start.", blocked_from: "todo", block_kind: "start", step: null });
  const stepless = readFileSync(story, "utf8");
  const noStep = await initiative.retryStep(api, ref);
  assert.equal(noStep.ok, false);
  assert.equal(readFileSync(story, "utf8"), stepless);

  const missing = await initiative.retryStep(api, { ...ref, storyId: "S9" });
  assert.equal(missing.ok, false);
  assert.deepEqual(created, []);
});
