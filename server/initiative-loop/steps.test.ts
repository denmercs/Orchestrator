import { APPROVE_MESSAGE } from "../gate-actions";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { DEFAULT_PHASES } from "../../shared/pipeline";
import { writeFrontmatter } from "../harness-layout";
import { RESUME_LINE, createInitiativeLoop, fixture, fakePaseo, noExtras, loop, storyMeta, tddSource, planDone, completed, implementEnded } from "../../test-support/initiative-loop-fixtures";

test("handOver moves agent: only when it names the old id", async () => {
  const { story, labels } = fixture("a1");
  const initiative = loop();

  await initiative.handOver(labels, "a1", "a2");
  assert.equal(storyMeta(story).agent, "a2");

  await initiative.handOver(labels, "a1", "a3");
  assert.equal(storyMeta(story).agent, "a2");
});

test("stepActive: true only for the story's agent while its marker is <step>-running", async () => {
  const { worktree, labels } = fixture("a1");
  const initiative = loop();
  assert.equal(await initiative.stepActive(labels, "a1"), true);
  assert.equal(await initiative.stepActive(labels, "other"), false);

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nimplement-done\n", "utf8");
  assert.equal(await initiative.stepActive(labels, "a1"), false);
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1\n\n## Status\nreview-running\n", "utf8");
  assert.equal(await initiative.stepActive(labels, "a1"), false);

  assert.equal(await initiative.stepActive({ ...labels, "loop-story": "S99" }, "a1"), false);
});

test("resumePrompt is the step prompt plus the resume line", async () => {
  const { labels } = fixture();
  const prompt = await loop().resumePrompt(labels);

  assert.ok(prompt);
  assert.match(prompt, /^Implement for story S1 — Demo story\.$/m);
  assert.match(prompt, /## This step: implement the story/);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
  assert.equal(await loop().resumePrompt({ ...labels, "loop-story": "S9" }), null);
});

test("resumePrompt gives a cycle agent back its cycle and the plan", async () => {
  const { worktree, labels } = fixture();
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Plan\nChange server/meter.ts.\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n",
    "utf8",
  );
  const prompt = await loop().resumePrompt({ ...labels, "loop-cycle": "2" });

  assert.ok(prompt);
  assert.match(prompt, /^Implement cycle 2 for story S1 — Demo story\.$/m);
  assert.match(prompt, /## Cycle 2 only\n- \[ \] Cycle 2 — Warns/);
  assert.match(prompt, /Change server\/meter\.ts\./);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
});

test("resumePrompt gives a parent Implement agent back only the cycles still unticked", async () => {
  const { worktree, labels } = fixture();
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-running\n\n## Plan\nChange server/meter.ts.\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → clear\n",
    "utf8",
  );
  const prompt = await loop().resumePrompt({ ...labels, "loop-cycles": "subagents" });

  assert.ok(prompt);
  assert.match(prompt, /## This step: run the cycles in subagents/);
  assert.match(prompt, /## Cycles to run\n- \[ \] Cycle 2 — Warns.*\n- \[ \] Cycle 3 — Resets/);
  assert.doesNotMatch(prompt, /Cycle 1 — Reads/);
  assert.match(prompt, /Change server\/meter\.ts\./);
  assert.ok(prompt.endsWith(`\n\n${RESUME_LINE}`));
});

test("after a hand-over, the new agent's implement-done starts exactly one Review agent; a repeat turn end and a tick start none", async () => {
  const { story, worktree, labels } = fixture("a1");
  // The fresh compact archived a1; f1 carries the same loop labels.
  const { api, created } = fakePaseo([{ id: "f1", labels: { ...labels, "context-from": "a1" } }]);
  const initiative = loop();
  await initiative.handOver(labels, "a1", "f1");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "f1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);
  await initiative.onTurnEnded(api, turnEnded);
  await initiative.tick();

  assert.deepEqual(
    created.map((agent) => [agent.workspace, agent.labels["loop-step"], agent.labels["loop-round"]]),
    [["ws1", "review", "1"]],
  );
  assert.equal(storyMeta(story).agent, "n1");
  assert.equal(storyMeta(story).step, "review");
});

test("a story marked pause_after_step blocks as a manager pause when Implement finishes, starts nothing, and clears the mark", async () => {
  const { story, worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  // The person asked to pause after this step; the agent then finishes it.
  writeFileSync(story, readFileSync(story, "utf8").replace("agent: a1\n", "agent: a1\npause_after_step: true\n"), "utf8");
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);
  await initiative.tick();

  // Blocked on the person's choice, from implementing, with nothing started and the mark spent.
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "manager-pause");
  assert.equal(meta.blocked_from, "implementing");
  assert.equal(meta.blocked_reason, "Paused after Implement, as you asked.");
  assert.ok(!meta.pause_after_step);
  assert.deepEqual(created, []);
  assert.match(readFileSync(join(worktree, ".harness", "state.md"), "utf8"), /implement-done/);
});

test("setPauseAfterStep marks and unmarks a running story, and refuses a story that isn't running with its current state", async () => {
  const { root, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const on = await initiative.setPauseAfterStep(ref, true);
  assert.equal(on.error, null);
  assert.equal(storyMeta(story).pause_after_step, "true");

  const off = await initiative.setPauseAfterStep(ref, false);
  assert.equal(off.error, null);
  assert.ok(!storyMeta(story).pause_after_step);

  // A todo story and an unknown story are refused, and the file is left as it was.
  writeFrontmatter(story, { status: "todo" });
  const refused = await initiative.setPauseAfterStep(ref, true);
  assert.match(refused.error ?? "", /todo/);
  assert.equal(refused.status, "todo");
  assert.ok(!storyMeta(story).pause_after_step);
  const missing = await initiative.setPauseAfterStep({ ...ref, storyId: "S9" }, true);
  assert.match(missing.error ?? "", /isn't on that board/);

  // A story at its PR step is refused: reconcile never pauses there, so the mark would outlive the PR.
  writeFrontmatter(story, { status: "pr-open", step: "pr" });
  const atPr = await initiative.setPauseAfterStep(ref, true);
  assert.match(atPr.error ?? "", /PR step/);
  assert.ok(!storyMeta(story).pause_after_step);
});

test("pauseStory turns a stuck block into a manager pause that keeps where it came from; other states are refused with their state", async () => {
  const { root, story } = fixture("a1");
  const initiative = loop();
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  // Running, so there is nothing stuck to pause.
  const running = await initiative.pauseStory(ref);
  assert.match(running.error ?? "", /implementing/);
  assert.equal(running.status, "implementing");
  assert.equal(storyMeta(story).status, "implementing");

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "stuck", blocked_reason: "Going in circles." });
  const paused = await initiative.pauseStory(ref);

  assert.equal(paused.error, null);
  const meta = storyMeta(story);
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_kind, "manager-pause");
  assert.equal(meta.blocked_from, "implementing");

  // Pausing again is refused: it is no longer a stuck block.
  const again = await initiative.pauseStory(ref);
  assert.match(again.error ?? "", /manager-pause/);
  assert.equal(again.status, "blocked");
});

test("resumeManagerPause reopens a paused story and starts the next step at once; anything else is refused with its state", async () => {
  const { root, story, worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  // Not paused: refused, and nothing starts.
  const refused = await initiative.resumeManagerPause(ref);
  assert.match(refused.error ?? "", /implementing/);
  assert.equal(refused.status, "implementing");

  // Paused after Implement: its marker is implement-done.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "manager-pause", blocked_reason: "Paused after Implement, as you asked." });
  const resumed = await initiative.resumeManagerPause(ref);

  assert.equal(resumed.error, null);
  assert.equal(storyMeta(story).step, "review");
  assert.deepEqual(
    created.map((agent) => agent.labels["loop-step"]),
    ["review"],
  );

  // The review agent is mid-step (not done), so the tick after Resume has nothing to advance.
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nreview-running\n", "utf8");
  // A pause that began on a stuck block keeps the signal, and Resume acknowledges it so the story isn't blocked again for it.
  writeFrontmatter(story, { status: "blocked", blocked_from: "reviewing", block_kind: "stuck", stuck_signal: "idle", blocked_reason: "Idle." });
  assert.equal((await initiative.pauseStory(ref)).error, null);
  assert.equal(storyMeta(story).stuck_signal, "idle");
  assert.equal((await initiative.resumeManagerPause(ref)).error, null);
  assert.equal(storyMeta(story).stuck_ack, "idle");

  // A story blocked on something else is refused and left alone.
  writeFrontmatter(story, { status: "blocked", blocked_from: "reviewing", block_kind: "stuck" });
  const other = await initiative.resumeManagerPause(ref);
  assert.match(other.error ?? "", /stuck/);
  assert.equal(storyMeta(story).status, "blocked");
});

test("a started step's agent gets the config readAgentConfig returns for that step and the loop config", async () => {
  const { worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  const asked: [string, unknown][] = [];
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async (_api, step, loopConfig) => {
      asked.push([step, loopConfig]);
      return { provider: `claude/${step}-model`, modeId: "auto" };
    },
    noExtras,
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await initiative.onTurnEnded(api, turnEnded);

  assert.deepEqual(asked, [["review", DEFAULT_LOOP_CONFIG]]);
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-step"], agent.config]),
    [["review", { provider: "claude/claude-opus-5-5", modeId: "auto" }]],
  );
});

test("a Review agent started with a missing Plan path is created and told; resumePrompt says the same", async () => {
  const { worktree, labels } = fixture("a1");
  const { api, created } = fakePaseo([{ id: "a1", labels }]);
  // The loop commits the finished step, and this test leaves a file to commit.
  execFileSync("git", ["config", "user.email", "loop@test"], { cwd: worktree });
  execFileSync("git", ["config", "user.name", "Loop"], { cwd: worktree });
  mkdirSync(join(worktree, "server"), { recursive: true });
  writeFileSync(join(worktree, "server", "meter.ts"), "export {};\n", "utf8");
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Plan\n**Files:** `server/meter.ts`, `server/gone.ts`, `server/fresh.ts` (new)\n",
    "utf8",
  );
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];
  const initiative = loop();

  await initiative.onTurnEnded(api, turnEnded);

  const line = "These paths in ## Plan don't exist: server/gone.ts. Find the right ones and correct ## Plan.";
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["review"]);
  assert.ok(created[0].prompt?.includes(line));
  const resumed = await initiative.resumePrompt(created[0].labels);
  assert.ok(resumed?.includes(line));
});

test("plan-done with two unticked cycles starts one parent Implement agent; with subagentCycles off, the Cycle 1 agent", async () => {
  const twoCycles =
    "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n";
  const parent = planDone();
  writeFileSync(join(parent.worktree, ".harness", "state.md"), twoCycles, "utf8");

  await loop().onTurnEnded(parent.api, parent.turnEnded("a1"));

  assert.equal(parent.created.length, 1);
  const [agent] = parent.created;
  assert.equal(agent.labels["loop-step"], "implement");
  assert.equal(agent.labels["loop-cycles"], "subagents");
  assert.equal(agent.labels["loop-cycle"], undefined);
  assert.match(agent.prompt ?? "", /## This step: run the cycles in subagents/);
  assert.match(agent.prompt ?? "", /## Cycles to run\n- \[ \] Cycle 1 — Reads.*\n- \[ \] Cycle 2 — Warns/);
  assert.equal(storyMeta(parent.story).cycles, "subagents");
  assert.equal(storyMeta(parent.story).cycle, undefined);

  const perCycle = planDone();
  writeFileSync(join(perCycle.worktree, ".harness", "state.md"), twoCycles, "utf8");
  const off = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );

  await off.onTurnEnded(perCycle.api, perCycle.turnEnded("a1"));

  assert.deepEqual(
    perCycle.created.map((item) => [item.labels["loop-cycle"], item.labels["loop-cycles"]]),
    [["1", undefined]],
  );
  assert.match(perCycle.created[0].prompt ?? "", /## Cycle 1 only/);
  assert.equal(storyMeta(perCycle.story).cycles, undefined);
});

// Fakes the turn end of the story's Diagnose agent a1 with `## Status` set to `status`.
function diagnoseEnded(status: string) {
  const fx = planDone();
  writeFrontmatter(fx.story, { step: "diagnose" });
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1 — Demo story\n\n## Status\n${status}\n\n## Plan\nChange \`server/meter.ts\`.\n\n**Files:**\n- \`server/meter.ts\`\n\n## Cycles\n- [ ] Cycle 1 — Reproduces: failing regression test → fix\n`,
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "diagnose" } }]);
  return { ...fx, api, created };
}

test("diagnose-done starts one Implement agent with no approval gate", async () => {
  const fx = diagnoseEnded("diagnose-done");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(fx.story).status, "implementing");
});

test("a Diagnose turn that ends without a marker is stalled, not awaiting approval", async () => {
  const fx = diagnoseEnded("diagnose-running");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "planning");
  assert.equal(storyMeta(fx.story).stalled, "It ended its turn without writing the step's marker.");
});

test("diagnose-blocked blocks the story with its reason", async () => {
  const fx = diagnoseEnded("diagnose-blocked\nCannot reproduce on main.");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "blocked");
  assert.equal(storyMeta(fx.story).blocked_reason, "Cannot reproduce on main.");
  assert.equal(storyMeta(fx.story).block_kind, "step");
});

test("a Diagnose blocked by the retry limit that then writes diagnose-done is resumed and starts Implement", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { status: "blocked", blocked_from: "planning", block_kind: "step", block_cause: "idle", cause_tally: "idle:2" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.deepEqual([storyMeta(fx.story).status, storyMeta(fx.story).block_kind], ["implementing", undefined]);
});

test("starting a new step clears the stuck counters and the nudge", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { idle_turns: 2, fail_tests: '["a"]', fail_runs: 2, stuck_nudged: 1, mid_turn: "t1", mid_fingerprint: "f", mid_changed: "2026-10-11T09:00:00.000Z", mid_nudged: "2026-10-11T09:00:00.000Z" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.idle_turns, meta.fail_tests, meta.fail_runs, meta.stuck_nudged], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([meta.mid_turn, meta.mid_fingerprint, meta.mid_changed, meta.mid_nudged], [undefined, undefined, undefined, undefined]);
});

test("starting a new step clears the stuck acknowledgement and signal", async () => {
  const fx = diagnoseEnded("diagnose-done");
  writeFrontmatter(fx.story, { stuck_ack: "idle", stuck_signal: "idle" });

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.stuck_ack, meta.stuck_signal], [undefined, undefined]);
});

test("reopen clears the stuck counters and the nudge", async () => {
  const { root, story } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_from: "implementing",
    block_kind: "stuck",
    idle_turns: 3,
    fail_tests: '["a"]',
    fail_runs: 3,
    stuck_nudged: 1,
    mid_turn: "t1", mid_fingerprint: "f", mid_changed: "2026-10-11T09:00:00.000Z", mid_nudged: "2026-10-11T09:00:00.000Z",
  });

  await loop().reopen({ repo: root, initiative: "demo", storyId: "S1" });

  const meta = storyMeta(story);
  assert.deepEqual([meta.idle_turns, meta.fail_tests, meta.fail_runs, meta.stuck_nudged], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([meta.mid_turn, meta.mid_fingerprint, meta.mid_changed, meta.mid_nudged], [undefined, undefined, undefined, undefined]);
});

test("a per-cycle agent's implement-done with cycles left hands them to one parent Implement agent", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { cycle: 1 });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → reset\n",
    "utf8",
  );
  const { api, created } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-cycle": "1" } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await loop().onTurnEnded(api, turnEnded);

  assert.equal(git("log", "--format=%s"), "Reads");
  assert.deepEqual(
    created.map((agent) => [agent.labels["loop-cycle"], agent.labels["loop-cycles"]]),
    [[undefined, "subagents"]],
  );
  assert.match(created[0].prompt ?? "", /## Cycles to run\n- \[ \] Cycle 2 — Warns.*\n- \[ \] Cycle 3 — Resets/);
  assert.equal(storyMeta(fx.story).cycles, "subagents");
});

// A finished step in a fresh worktree repo with `## Status` set to `status`; returns the worktree's last commit subject.
async function commitAfter(step: string, status: string, frontmatter: Record<string, string | number | null>, labels: Record<string, string>) {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, frontmatter);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  // A bare origin the fix push can reach.
  const origin = join(fx.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("push", "-q", "-u", "origin", "HEAD");
  writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    `# S1 — Demo story\n\n## Status\n${status}\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n`,
    "utf8",
  );
  const { api } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": step, ...labels } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];
  await loop().onTurnEnded(api, turnEnded);
  return { subject: git("log", "-1", "--format=%s"), meta: storyMeta(fx.story) };
}

test("a cycle's implement-done commits with the agent's subject, cleaned; without one, the cycle name", async () => {
  const given = await commitAfter("implement", "implement-done\nS1: Read the meter from settings", { cycle: 1 }, { "loop-cycle": "1" });
  assert.equal(given.subject, "Read the meter from settings");

  const none = await commitAfter("implement", "implement-done", { cycle: 1 }, { "loop-cycle": "1" });
  assert.equal(none.subject, "Reads");
});

test("a Fix CI agent's fix-done commits with its subject; without one, 'Fix failing CI checks'", async () => {
  const given = await commitAfter("fix", "fix-done\nS1: Wait for the meter before reading it", { status: "pr-open", step: "pr" }, {});
  assert.equal(given.subject, "Wait for the meter before reading it");
  assert.equal(given.meta.status, "pr-open");

  const none = await commitAfter("fix", "fix-done", { status: "pr-open", step: "pr" }, {});
  assert.equal(none.subject, "Fix failing CI checks");
});

test("review-done on a branch with no commits over its base closes the story without a PR", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "reviewing", step: "review" });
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
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  const before = Date.now();

  await loop().onTurnEnded(api, turnEnded);

  const meta = storyMeta(fx.story);
  assert.deepEqual([meta.status, meta.pr, meta.blocked_reason], ["merged", undefined, undefined]);
  const stamped = Date.parse(String(meta.merged_at));
  assert.ok(stamped >= before && stamped <= Date.now(), `merged_at ${meta.merged_at} is not within the run`);
  assert.match(readFileSync(fx.story, "utf8"), /### Nothing to ship/);
  assert.equal(git("ls-remote", "--heads", "origin", "feature/s1"), "");
});

test("an older Implement agent without the parent label doesn't move a story its parent owns", async () => {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { cycles: "subagents", agent: "n9" });
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n",
    "utf8",
  );
  // a1 is a round-1 Implement agent from before the parent: same step, no cycle, no `loop-cycles`.
  const { api, created } = fakePaseo([
    { id: "a1", labels: fx.labels },
    { id: "n9", labels: { ...fx.labels, "loop-cycles": "subagents" } },
  ]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
    ReturnType<typeof loop>["onTurnEnded"]
  >[1];

  await loop().onTurnEnded(api, turnEnded);

  assert.equal(created.length, 0);
  assert.equal(storyMeta(fx.story).status, "implementing");
});

// A pipeline whose Implement phase has the tdd extra from a connected folder source.
function tddPipeline() {
  const source = tddSource();
  const phases = DEFAULT_PHASES.map((phase) =>
    phase.id === "implement" ? { ...phase, extras: [{ name: "tdd", source: source.id }] } : phase,
  );
  return { phases, sources: [source] };
}

// A loop that reads `pipeline` on each call, so a test can change it between steps. One agent per
// cycle, as these tests were written for.
function tddLoop(pipeline = tddPipeline()) {
  return createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }),
    async () => FALLBACK_AGENT_CONFIG,
    async () => pipeline,
  );
}

test("an Implement step copies its extras into the worktree and names them in the prompt", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  const initiative = tddLoop();

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-cycle"]]), [["implement", "1"]]);
  assert.ok(existsSync(join(worktree, ".claude", "skills", "tdd", "SKILL.md")), "expected .claude/skills/tdd/SKILL.md");
  assert.ok(created[0].prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), created[0].prompt);
  assert.equal(storyMeta(story).step_skills, "tdd (.agents/skills/tdd/SKILL.md)");
});

test("a resumed Implement agent gets the first prompt's skills line even after the phase drops the extra", async () => {
  const { api, created, turnEnded } = planDone();
  const pipeline = tddPipeline();
  const initiative = tddLoop(pipeline);
  await initiative.onTurnEnded(api, turnEnded("a1"));
  pipeline.phases = DEFAULT_PHASES;

  const prompt = await initiative.resumePrompt(created[0].labels);

  assert.ok(prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), prompt ?? "no resume prompt");
});

test("a resumed Implement agent whose story has no step_skills gets the looked-up paths", async () => {
  const { story, api, created, turnEnded } = planDone();
  const initiative = tddLoop();
  await initiative.onTurnEnded(api, turnEnded("a1"));
  writeFrontmatter(story, { step_skills: null });

  const prompt = await initiative.resumePrompt(created[0].labels);

  assert.equal(storyMeta(story).step_skills, undefined);
  assert.ok(prompt?.includes("Also use these skills: tdd (.agents/skills/tdd/SKILL.md)."), prompt ?? "no resume prompt");
});

test("a skill copy that throws doesn't stop the step; its error goes on the story", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  // A file where the .claude folder should be, so creating .claude/skills fails mid-copy.
  writeFileSync(join(worktree, ".claude"), "", "utf8");
  const initiative = tddLoop();

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.match(storyMeta(story).skill_warnings ?? "", /^skills: /);
  assert.ok(created[0].prompt?.includes("Also use these skills: tdd."), created[0].prompt);
});

test("a skill warning doesn't stop the step; it goes on the story until a clean step start clears it", async () => {
  const { story, worktree, api, created, turnEnded } = planDone();
  const phases = DEFAULT_PHASES.map((phase) =>
    phase.id === "implement" ? { ...phase, extras: [{ name: "tdd", source: "gone" }] } : phase,
  );
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases, sources: [] }),
  );

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.equal(storyMeta(story).skill_warnings, 'tdd: source "gone" is not connected or is off.');

  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-done\n", "utf8");
  await initiative.onTurnEnded(api, turnEnded("n1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement", "review"]);
  assert.equal(storyMeta(story).skill_warnings, undefined);
});

test("an unreadable pipeline doesn't stop the step; its error goes on the story", async () => {
  const { story, api, created, turnEnded } = planDone();
  const initiative = createInitiativeLoop(
    async () => DEFAULT_LOOP_CONFIG,
    async () => FALLBACK_AGENT_CONFIG,
    async () => {
      throw new Error("settings unreadable");
    },
  );

  await initiative.onTurnEnded(api, turnEnded("a1"));

  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  assert.match(storyMeta(story).skill_warnings ?? "", /settings unreadable/);
});

// Characterization of reconcile's transitions, pinned before the loop becomes a tree (story S1).

test("a Plan turn that ends without plan-done is awaiting approval, not stalled", async () => {
  const fx = planDone();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n", "utf8");

  await loop().onTurnEnded(fx.api, fx.turnEnded("a1"));

  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
  assert.equal(storyMeta(fx.story).stalled, undefined);
});

// A Plan turn that ended asking for approval, in an initiative whose initiative.md sets `approve: auto`.
function autoApproveFixture(approve = "auto") {
  const fx = fixture("a1");
  writeFrontmatter(join(fx.root, ".harness", "initiatives", "demo", "initiative.md"), { approve });
  writeFrontmatter(fx.story, { status: "planning", step: "plan" });
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n\n## Plan\n\nAdd the meter.\n", "utf8");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "plan" } }]);
  const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
  return { ...fx, api, created, sent, turnEnded };
}

test("approve: auto approves a plan once: the planner gets the Approve message and the story keeps planning", async () => {
  const fx = autoApproveFixture();

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.deepEqual(fx.sent.map((item) => [item.id, item.text]), [["a1", APPROVE_MESSAGE]]);
  assert.equal(storyMeta(fx.story).status, "planning");
  assert.equal(storyMeta(fx.story).auto_approved, "plan");
  assert.equal(fx.created.length, 0);

  // The planner asks again after the approval: that one waits for a person.
  await loop().onTurnEnded(fx.api, fx.turnEnded);
  assert.equal(fx.sent.length, 1);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
});

test("approve: auto picks up a story already waiting at the plan gate on the next tick", async () => {
  const fx = autoApproveFixture();
  writeFrontmatter(fx.story, { status: "awaiting-approval" });
  const initiative = loop();
  initiative.rememberHost(fx.api);

  await initiative.tick();

  assert.deepEqual(fx.sent.map((item) => item.text), [APPROVE_MESSAGE]);
  assert.equal(storyMeta(fx.story).status, "planning");
});

test("approve: auto doesn't approve a planner that wrote no plan (its session died or hit a usage limit)", async () => {
  const fx = autoApproveFixture();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-running\n\n## Plan\n\n## Open decisions\n", "utf8");

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.equal(fx.sent.length, 0);
  assert.equal(storyMeta(fx.story).auto_approved, undefined);
});

test("without approve: auto the plan gate still waits for a person", async () => {
  const fx = autoApproveFixture("manual");

  await loop().onTurnEnded(fx.api, fx.turnEnded);

  assert.equal(fx.sent.length, 0);
  assert.equal(storyMeta(fx.story).status, "awaiting-approval");
});

test("with subagentCycles off, a cycle agent's implement-done starts the next cycle's own agent at round 1", async () => {
  const fx = implementEnded(
    "# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n- [ ] Cycle 3 — Resets: reset test → reset\n",
    { cycle: 1 },
    { "loop-cycle": "1" },
  );

  await fx.end(
    createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, subagentCycles: false }), async () => FALLBACK_AGENT_CONFIG, noExtras),
  );

  assert.equal(fx.git("log", "--format=%s"), "Reads");
  assert.deepEqual(
    fx.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"], agent.labels["loop-cycle"], agent.labels["loop-cycles"]]),
    [["implement", "1", "2", undefined]],
  );
  assert.match(fx.created[0].prompt ?? "", /## Cycle 2 only/);
  assert.equal(storyMeta(fx.story).cycle, "2");
});

test("a fix round's implement-done starts Review at that round and commits 'Fix review findings' without a subject", async () => {
  const fx = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", { round: 2 }, { "loop-round": "2" });

  await fx.end();

  assert.equal(fx.git("log", "--format=%s"), "Fix review findings");
  assert.deepEqual(fx.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]), [["review", "2"]]);
  assert.equal(storyMeta(fx.story).status, "reviewing");
  assert.equal(storyMeta(fx.story).round, "2");
});

test("implement-blocked puts its detail in blocked_reason, or a default pointing at the session", async () => {
  const detailed = implementEnded("# S1 — Demo story\n\n## Status\nimplement-blocked\nNeeds a key.\n", {}, {});
  await detailed.end();
  assert.equal(storyMeta(detailed.story).status, "blocked");
  assert.equal(storyMeta(detailed.story).blocked_reason, "Needs a key.");
  assert.equal(detailed.created.length, 0);

  const bare = implementEnded("# S1 — Demo story\n\n## Status\nimplement-blocked\n", {}, {});
  await bare.end();
  assert.equal(storyMeta(bare.story).blocked_reason, "Implement is blocked; open its session.");
});

test("a marker written mid-turn is ignored by the tick until the turn ends, then acted on once", async () => {
  const fx = implementEnded("# S1 — Demo story\n\n## Status\nimplement-done\n", {}, {});
  const running = fakePaseo([{ id: "a1", labels: fx.labels, status: "running" }]);
  const initiative = loop();
  initiative.rememberHost(running.api);

  await initiative.tick();

  assert.equal(running.created.length, 0);
  assert.equal(storyMeta(fx.story).step, "implement");
  assert.equal(fx.git("rev-list", "--all", "--count"), "0");
  assert.match(fx.git("status", "--porcelain"), /meter\.ts/);

  await initiative.onTurnEnded(fx.api, completed);

  assert.equal(fx.git("log", "--format=%s"), "Demo story");
  assert.deepEqual(fx.created.map((agent) => agent.labels["loop-step"]), ["review"]);
});
