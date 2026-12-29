import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { ADVISOR_TIMEOUT_MS, ADVISOR_VERDICT_CHARS, adviseOnce, checkAdvisor, advisorPrompt, finishAdvice, readOnlyConfig, writeAdvisorSection } from "./advisor";
import { storyDecisions } from "./decision-log";
import { frontmatter, readStoryFiles, writeFrontmatter } from "./harness-layout";
import { KIND } from "./initiative-loop/common";
import { createContext } from "./initiative-loop/context";

const inputs = {
  cycle: "Cycle 3 - parse the header row",
  failing: ["parses a header row", "skips blank lines"],
  group: "Both fail with: Cannot read properties of undefined (reading 'split')",
  logTails: ["log-tail-one: expected 2 got 0", "log-tail-two: TypeError at parse.ts:12"],
  diff: "diff --git a/parse.ts b/parse.ts\n+const cols = row.split(',');",
};

test("the prompt carries the cycle, failing names, root-cause group, log tails and diff", () => {
  // Arrange and act
  const prompt = advisorPrompt(inputs);

  // Assert: every input the advisor needs to find the cause is in front of it
  assert.match(prompt, /Cycle 3 - parse the header row/);
  assert.match(prompt, /parses a header row/);
  assert.match(prompt, /skips blank lines/);
  assert.match(prompt, /reading 'split'/);
  assert.match(prompt, /log-tail-one: expected 2 got 0/);
  assert.match(prompt, /log-tail-two: TypeError at parse\.ts:12/);
  assert.match(prompt, /const cols = row\.split/);
});

test("the prompt asks for three lines as a reply only, with no files and no ExitPlanMode", () => {
  const prompt = advisorPrompt(inputs);

  assert.match(prompt, /three lines/i);
  assert.match(prompt, /cause/i);
  assert.match(prompt, /what to change/i);
  assert.match(prompt, /which file/i);
  assert.match(prompt, /do not write any files/i);
  assert.match(prompt, /do not call ExitPlanMode/i);
});

test("a long diff is cut to about 400 lines and says so", () => {
  // Arrange: 1,000 numbered diff lines
  const diff = Array.from({ length: 1000 }, (_, i) => `+line-${i + 1}`).join("\n");

  // Act
  const prompt = advisorPrompt({ ...inputs, diff });

  // Assert: the head is kept, the tail is dropped, and the cut is marked
  assert.match(prompt, /\+line-400\b/);
  assert.doesNotMatch(prompt, /\+line-401\b/);
  assert.match(prompt, /600 more lines/);
});

test("a short diff is kept whole with no cut marker", () => {
  const prompt = advisorPrompt(inputs);

  assert.doesNotMatch(prompt, /more lines/);
});

test("Claude runs the advisor in plan mode and Cursor in ask mode, keeping the rest of the config", () => {
  const claude = readOnlyConfig({ provider: "claude/opus", modeId: "auto", thinkingOptionId: "high" });
  const cursor = readOnlyConfig({ provider: "cursor/grok-4.7", modeId: "agent" });

  assert.deepEqual(claude, { provider: "claude/opus", modeId: "plan", thinkingOptionId: "high" });
  assert.deepEqual(cursor, { provider: "cursor/grok-4.7", modeId: "ask" });
});

// A story stuck on the same failing test at the cap, a loop context over a fake host with the Implement agent live.
function stuck(readAgentConfig: () => Promise<typeof FALLBACK_AGENT_CONFIG> = async () => FALLBACK_AGENT_CONFIG) {
  const root = mkdtempSync(join(tmpdir(), "advisor-"));
  const initDir = join(root, ".harness", "initiatives", "demo");
  const phase = join(initDir, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(
    join(phase, "stories", "01-story.md"),
    `---\nid: S1\ntitle: Demo\nstatus: implementing\nstep: implement\nround: 2\nworkspace: ws1\nworktree: ${join(root, "wt")}\nagent: a1\ncycle: 3\nfail_tests: '["parses a header row"]'\ncause_tally: "same-test-failing:2"\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  const fake = fakeLoopHost([{ id: "a1", labels: {} }]);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(root, "registry.json"),
  });
  ctx.host = fake.host;
  const story = () => readStoryFiles(phase)[0];
  const meta = () => frontmatter(readFileSync(story().path, "utf8"));
  const failure = { reason: "Same tests failing", kind: "stuck" as const, loop: { init: { root, slug: "demo", dir: initDir }, phaseDir: phase } };
  return { ...fake, ctx, story, meta, failure };
}

const gather = async () => inputs;

test("adviseOnce starts a labelled read-only advisor, marks the story and stops the running Implement turn", async () => {
  // Arrange
  const { ctx, story, meta, failure, created, sent } = stuck();

  // Act
  const started = await adviseOnce(ctx, story(), failure, gather);

  // Assert: one advisor agent, labelled for the story and step, in the read-only mode, with the prompt built from the inputs
  assert.equal(started, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels.kind, KIND);
  assert.equal(created[0].labels["loop-story"], "S1");
  assert.equal(created[0].labels["loop-step"], "advisor");
  assert.equal(created[0].labels["loop-round"], "2");
  assert.ok(["plan", "ask"].includes(created[0].config?.modeId ?? ""));
  assert.match(created[0].prompt ?? "", /Cycle 3 - parse the header row/);
  // The story records the advice and starts the streak over
  assert.equal(meta().advised_for, "implement:2");
  assert.equal(meta().advisor_agent, "n1");
  assert.ok(!Number.isNaN(Date.parse(meta().advised_at)));
  assert.ok(!(meta().cause_tally ?? "").includes("same-test-failing"));
  // The Implement agent is told to stop and wait, interrupting its turn
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "a1");
  assert.match(sent[0].text, /advisor is looking/i);
  assert.equal(sent[0].options?.activeTurnBehavior, "interrupt");
});

test("an interrupt that fails does not stop the advisor from being marked", async () => {
  const { ctx, story, meta, failure, host } = stuck();
  host.sendToStep = async () => {
    throw new Error("gone");
  };

  await adviseOnce(ctx, story(), failure, gather);

  assert.equal(meta().advisor_agent, "n1");
});

test("a host that fails to start the advisor blocks the story with the same-test-failing alert", async () => {
  // Arrange
  const { ctx, story, meta, failure, host } = stuck();
  host.startStepAgent = async () => {
    throw new Error("no capacity");
  };

  // Act
  await adviseOnce(ctx, story(), failure, gather);

  // Assert: blocked with the alert, and no advisor is recorded
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "same-test-failing");
  assert.equal(meta().alert, "same-test-failing");
  assert.equal(meta().advisor_agent, undefined);
});

test("an unreadable agent config blocks the story with the alert and starts nothing", async () => {
  const { ctx, story, meta, failure, created } = stuck(async () => {
    throw new Error("no config");
  });

  await adviseOnce(ctx, story(), failure, gather);

  assert.equal(created.length, 0);
  assert.equal(meta().status, "blocked");
  assert.equal(meta().alert, "same-test-failing");
});

// The advisor has been started; its turn ends with `event`. The worktree holds a state.md with a Cycles section.
async function advised(state = "# Story\n\n## Plan\n\nPlan text.\n\n## Cycles\n\n- [ ] Cycle 1 - first\n- [x] Cycle 2 - second\n- [ ] Cycle 3 - parse the header row\n") {
  const setup = stuck();
  mkdirSync(join(setup.story().meta.worktree, ".harness"), { recursive: true });
  writeFileSync(join(setup.story().meta.worktree, ".harness", "state.md"), state, "utf8");
  writeFileSync(
    setup.story().path,
    readFileSync(setup.story().path, "utf8").replace("---\n\n", "idle_turns: 2\nfail_runs: 3\nceremony_turns: 1\nfail_edits: tests\nstuck_ack: idle\n---\n\n"),
    "utf8",
  );
  await adviseOnce(setup.ctx, setup.story(), setup.failure, gather);
  const finish = (event: { agentId?: string; outcome: { kind: "completed" } | { kind: "failed"; message: string } | { kind: "canceled" }; reply?: string; timeline?: object[] }) =>
    finishAdvice(setup.ctx, setup.host, setup.failure.loop.init, setup.failure.loop.phaseDir, setup.story(), {
      agentId: event.agentId ?? "n1",
      outcome: event.outcome,
      timeline: event.timeline ?? [{ type: "user_message" }, ...(event.reply === undefined ? [] : [{ type: "assistant_message", text: event.reply }])],
    });
  return { ...setup, finish, state: () => readFileSync(join(setup.story().meta.worktree, ".harness", "state.md"), "utf8") };
}

test("writeAdvisorSection replaces an earlier Advisor section and keeps the other headings", () => {
  const state = "## Plan\n\nPlan text.\n\n## Advisor\n\nold verdict\n\n## Cycles\n\n- [ ] Cycle 1 - a\n";

  const next = writeAdvisorSection(state, "new verdict");

  assert.match(next, /## Advisor\n\nnew verdict/);
  assert.doesNotMatch(next, /old verdict/);
  assert.match(next, /## Plan\n\nPlan text\./);
  assert.match(next, /## Cycles\n\n- \[ \] Cycle 1 - a/);
  assert.equal(next.match(/## Advisor/g)?.length, 1);
});

test("writeAdvisorSection appends a section when there is none, and caps the verdict at 1,500 characters", () => {
  const next = writeAdvisorSection("## Plan\n\nPlan text.\n", "x".repeat(2000));

  assert.match(next, /## Plan\n\nPlan text\.\n/);
  assert.ok(next.includes(`## Advisor\n\n${"x".repeat(ADVISOR_VERDICT_CHARS)}`));
  assert.ok(!next.includes("x".repeat(ADVISOR_VERDICT_CHARS + 1)));
  assert.equal(ADVISOR_VERDICT_CHARS, 1500);
});

test("a good reply is written under ## Advisor, the stuck counters clear and Implement starts told to read it", async () => {
  // Arrange
  const { finish, state, meta, created } = await advised();
  assert.equal(meta().advisor_agent, "n1");
  assert.equal(meta().idle_turns, "2");

  // Act
  await finish({ outcome: { kind: "completed" }, reply: "Cause: split on undefined.\nChange: guard the row.\nFile: parse.ts" });

  // Assert: the verdict is in state.md beside the other headings
  assert.match(state(), /## Advisor\n\nCause: split on undefined\./);
  assert.match(state(), /## Plan\n\nPlan text\./);
  // The advisor is done and the streak starts over
  for (const key of ["advisor_agent", "idle_turns", "fail_tests", "fail_runs", "ceremony_turns", "fail_edits", "stuck_ack"]) {
    assert.equal(meta()[key], undefined, key);
  }
  // A fresh Implement agent for the story's cycle, whose prompt starts with the advised line
  const implement = created.find((agent) => agent.labels["loop-step"] === "implement");
  assert.ok(implement);
  assert.equal(implement.labels["loop-advised"], "1");
  assert.equal(implement.labels["loop-cycle"], "3");
  assert.match(implement.prompt ?? "", /^Read `## Advisor` in `\.harness\/state\.md` first/);
});

test("on a projected history of two earlier turns, the advice written is this turn's reply, not an older one", async () => {
  // Arrange: Paseo hands back the whole history, oldest first; the advisor's older turns answered differently
  const { finish, state } = await advised();
  const timeline = [
    { type: "user_message", text: "first ask" },
    { type: "assistant_message", text: "Cause: OLD-ONE." },
    { type: "user_message", text: "second ask" },
    { type: "assistant_message", text: "Cause: OLD-TWO." },
    { type: "user_message", text: "this turn's ask" },
    { type: "assistant_message", text: "Cause: THIS-TURN." },
  ];

  // Act
  await finish({ outcome: { kind: "completed" }, timeline });

  // Assert: only this turn's reply is under ## Advisor
  assert.match(state(), /## Advisor\n\nCause: THIS-TURN\./);
  assert.doesNotMatch(state(), /OLD-ONE|OLD-TWO/);
});

test("a reply with nothing in it blocks the story with the alert and clears the advisor", async () => {
  const { finish, meta, created } = await advised();

  await finish({ outcome: { kind: "completed" }, reply: "   " });

  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "same-test-failing");
  assert.equal(meta().alert, "same-test-failing");
  assert.equal(meta().advisor_agent, undefined);
  assert.equal(created.filter((agent) => agent.labels["loop-step"] === "implement").length, 0);
});

test("a failed advisor turn blocks the story with the alert", async () => {
  const { finish, meta } = await advised();

  await finish({ outcome: { kind: "failed", message: "boom" }, reply: "Cause: a good looking reply" });

  assert.equal(meta().status, "blocked");
  assert.equal(meta().alert, "same-test-failing");
  assert.equal(meta().advisor_agent, undefined);
  assert.match(meta().blocked_reason, /boom/);
});

test("a canceled advisor blocks the story without an alert and says it was stopped", async () => {
  const { finish, meta } = await advised();

  await finish({ outcome: { kind: "canceled" } });

  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "same-test-failing");
  assert.equal(meta().alert, undefined);
  assert.equal(meta().advisor_agent, undefined);
  assert.match(meta().blocked_reason, /stopped/i);
});

test("a turn from a stale advisor session changes nothing", async () => {
  const { finish, meta, state, created } = await advised();
  const before = state();

  await finish({ agentId: "old-advisor", outcome: { kind: "completed" }, reply: "Cause: stale" });

  assert.equal(meta().status, "implementing");
  assert.equal(meta().advisor_agent, "n1");
  assert.equal(state(), before);
  assert.equal(created.length, 1);
});

test("an advisor whose session is gone blocks the story with the alert and clears the advisor", async () => {
  // Arrange: an advisor was started, then its session disappeared from the host
  const { ctx, host, story, meta, live } = await advised();
  live.splice(live.findIndex((agent) => agent.id === "n1"), 1);

  // Act
  await checkAdvisor(ctx, host, story());

  // Assert
  assert.equal(meta().status, "blocked");
  assert.equal(meta().block_cause, "same-test-failing");
  assert.equal(meta().alert, "same-test-failing");
  assert.equal(meta().advisor_agent, undefined);
});

test("an advisor still running past the timeout blocks the story with the alert", async () => {
  const { ctx, host, story, meta } = await advised();
  writeFrontmatter(story().path, { advised_at: new Date(Date.now() - ADVISOR_TIMEOUT_MS - 60_000).toISOString() });

  await checkAdvisor(ctx, host, story());

  assert.equal(meta().status, "blocked");
  assert.equal(meta().alert, "same-test-failing");
  assert.equal(meta().advisor_agent, undefined);
  assert.match(meta().blocked_reason, /minutes/);
});

test("an advisor that is alive and within the time is left alone", async () => {
  const { ctx, host, story, meta } = await advised();

  await checkAdvisor(ctx, host, story());

  assert.equal(meta().status, "implementing");
  assert.equal(meta().advisor_agent, "n1");
  assert.equal(meta().alert, undefined);
});

test("a host that doesn't answer leaves the advisor alone even past the timeout", async () => {
  const { ctx, host, story, meta } = await advised();
  writeFrontmatter(story().path, { advised_at: new Date(Date.now() - ADVISOR_TIMEOUT_MS - 60_000).toISOString() });

  await checkAdvisor(ctx, { ...host, refreshSession: async () => undefined as never }, story());

  assert.equal(meta().status, "implementing");
  assert.equal(meta().advisor_agent, "n1");
});

test("advice given in another step restarts that step, not Implement", async () => {
  // Arrange: the story is in Review when the advisor answers
  const { finish, created, story } = await advised();
  writeFileSync(story().path, readFileSync(story().path, "utf8").replace("step: implement", "step: review"), "utf8");

  // Act
  await finish({ outcome: { kind: "completed" }, reply: "Cause: x.\nChange: y.\nFile: z.ts" });

  // Assert
  assert.ok(created.find((agent) => agent.labels["loop-step"] === "review"));
  assert.equal(created.find((agent) => agent.labels["loop-step"] === "implement"), undefined);
});

test("a good reply writes an advisor line whose why is the verdict's cause, by the advisor", async () => {
  // Arrange
  const { finish, story } = await advised();

  // Act
  await finish({ outcome: { kind: "completed" }, reply: "Cause: the header row is read before it is split.\nChange: split first.\nFile: parse.ts" });

  // Assert: the line records who answered and the cause it gave, not a canned sentence
  const dir = dirname(dirname(dirname(dirname(story().path))));
  const [line, ...rest] = storyDecisions(dir, story().id).filter((entry) => entry.kind === "advisor");
  assert.equal(rest.length, 0);
  assert.equal(line!.by, "advisor");
  assert.equal(line!.why, "Cause: the header row is read before it is split.");
});

test("an advisor that gave no answer writes no advisor line", async () => {
  const { finish, story } = await advised();

  await finish({ outcome: { kind: "completed" } });

  const dir = dirname(dirname(dirname(dirname(story().path))));
  assert.deepEqual(storyDecisions(dir, story().id).filter((entry) => entry.kind === "advisor"), []);
  assert.equal(storyDecisions(dir, story().id).some((entry) => entry.kind === "block"), true);
});
