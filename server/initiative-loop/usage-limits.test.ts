import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { DEFAULT_LOOP_CONFIG } from "../../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../../shared/agent-runner";
import { writeFrontmatter } from "../harness-layout";
import { nudgePrompt } from "../story-steps";
import { createInitiativeLoop, fixture, fakePaseo, noExtras, loop, storyMeta, ended, limitMessage, claudeAt, } from "../../test-support/initiative-loop-fixtures";

test("a failed turn marks the step stalled with its cause; the tick nudges that session once and tallies the cause", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "failed", error: { message: "boom" } }));
  assert.deepEqual([storyMeta(story).stalled, storyMeta(story).stalled_cause], ["Its last turn failed: boom", "session-died"]);
  assert.deepEqual(sent, [], "the turn end itself sends nothing; the tick does");

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("Its last turn failed: boom") }]);
  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).cause_tally, "session-died:1");
  assert.deepEqual([storyMeta(story).stalled, storyMeta(story).stalled_cause, storyMeta(story).status], [undefined, undefined, "implementing"]);
});

test("a turn that hit the usage limit pauses the story until the reset: no nudge, no retry, no new story", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();

  await initiative.onTurnEnded(api, ended("a1", { kind: "failed", error: { message: limitMessage(new Date(Date.now() + 3_600_000)) } }));
  assert.equal(storyMeta(story).stalled, undefined);
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).cause_tally, undefined);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a turn that ends on the usage limit as its reply pauses the story too, not a stall", async () => {
  const { story, labels } = fixture("a1");
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  const timeline = [
    { type: "user_message", text: "Carry on with this step." },
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am (America/Chicago)" },
  ];

  await initiative.onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));
  assert.equal(storyMeta(story).stalled, undefined);
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());

  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a reply that only talks about the usage limit mid-work is still a stall", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [
    { type: "assistant_message", text: "You've hit your session limit · resets 2:30am" },
    { type: "assistant_message", text: "I updated usage-limit.ts so the loop waits for the reset." },
  ];

  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  assert.equal(storyMeta(story).paused_until, undefined);
  assert.equal(storyMeta(story).stalled, "It ended its turn without writing the step's marker.");
});

test("a reply that only mentions a limit is a stall, not a pause: no hold on new stories", async () => {
  for (const text of [
    "rate limit reached",
    "retry limit reached",
    `The loop pauses on the usage limit. ${"More detail on how. ".repeat(12)}`,
  ]) {
    const { story, labels } = fixture("a1");
    const { api } = fakePaseo([{ id: "a1", labels }]);

    await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, [{ type: "assistant_message", text }]));

    assert.equal(storyMeta(story).paused_until, undefined, text);
    assert.equal(storyMeta(story).stalled, "It ended its turn without writing the step's marker.", text);
  }
});

test("the real notice as the reply pauses the story for Claude, so only Claude's stories are held", async () => {
  const { story, labels } = fixture("a1");
  const { api } = fakePaseo([{ id: "a1", labels }]);
  const timeline = [{ type: "assistant_message", text: limitMessage(new Date(Date.now() + 3_600_000)) }];

  await loop().onTurnEnded(api, ended("a1", { kind: "completed" }, timeline));

  assert.equal(storyMeta(story).paused_for, "claude");
  assert.ok(Date.parse(storyMeta(story).paused_until ?? "") > Date.now());
});

test("once the reset has passed, the tick nudges the paused session without counting a retry", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:1", paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).paused_until, undefined);
  assert.equal(storyMeta(story).cause_tally, "idle:1");
});

test("a paused story at maxRetries still resumes: the pause isn't a retry", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { cause_tally: "idle:2", paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).status, "implementing");
});

test("a pause that ended inside the hold window waits for the window to close", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  const { api, sent } = fakePaseo([{ id: "a1", labels }]);
  const hour = new Date().getHours();
  const holding = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, holdFrom: hour, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  holding.rememberHost(api);

  await holding.tick();
  assert.deepEqual(sent, []);
  assert.ok(storyMeta(story).paused_until);

  const open = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, holdFrom: (hour + 1) % 24, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  open.rememberHost(api);
  await open.tick();
  assert.equal(sent.length, 1);
});

test("a stalled step whose provider is at its plan limit is paused, not nudged: no retry counted", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:1" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  await initiative.tick();

  assert.deepEqual([sent, created], [[], []]);
  const meta = storyMeta(story);
  assert.ok(Date.parse(meta.paused_until ?? "") > Date.now() + 3_600_000);
  assert.equal(meta.paused_for, "claude");
  assert.equal(meta.stalled, undefined);
  assert.equal(meta.cause_tally, "idle:1");
  assert.equal(meta.status, "implementing");
});

test("a dead session whose provider is at its plan limit isn't restarted into it", async () => {
  const { story } = fixture("a1");
  const { api, created } = fakePaseo([], { providers: claudeAt(99.5) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(created, []);
  assert.equal(storyMeta(story).paused_for, "claude");
  assert.equal(storyMeta(story).cause_tally, undefined);
});

test("a pause whose reset passed while the limit still holds is paused again, not nudged", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  const weekly = new Date(Date.now() + 3 * 86_400_000);
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100, weekly) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(sent, []);
  assert.equal(Date.parse(storyMeta(story).paused_until ?? ""), weekly.getTime() + 120_000);
});

test("only the step's own provider gates it: a Claude limit leaves a Cursor step's nudge alone", async () => {
  const { story, labels } = fixture("a1", "quickpress");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => ({ provider: "cursor" }), noExtras);
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).paused_for, undefined);
});

test("a model-qualified provider (claude/opus) is gated by its provider's limit", async () => {
  const { story, labels } = fixture("a1", "quickpress");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  const { api, sent } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => ({ provider: "claude/opus" }), noExtras);
  initiative.rememberHost(api);

  await initiative.tick();

  assert.deepEqual(sent, []);
  assert.equal(storyMeta(story).paused_for, "claude");
});

test("a daemon that can't answer leaves the last known limit in place", async () => {
  const { story, labels } = fixture("a1");
  const usage: { providers: unknown[] | null } = { providers: claudeAt(100) };
  const { api, sent } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();

  usage.providers = null;
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, []);

  usage.providers = claudeAt(20);
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
  assert.equal(storyMeta(story).paused_for, undefined);
});

test("a given-up block makes the block time and the step's provider at its limit turns it back into a pause", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:2" });
  const usage: { providers: unknown[] | null } = { providers: claudeAt(10) };
  const { api, sent } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");
  assert.ok(Date.parse(storyMeta(story).blocked_at ?? "") <= Date.now());

  usage.providers = claudeAt(100);
  await initiative.tick();

  const meta = storyMeta(story);
  assert.equal(meta.status, "implementing");
  assert.deepEqual([meta.blocked_reason, meta.blocked_from, meta.block_kind, meta.cause_tally], [undefined, undefined, undefined, undefined]);
  assert.equal(meta.paused_for, "claude");
  assert.ok(Date.parse(meta.paused_until ?? "") > Date.now());
  assert.deepEqual(sent, []);

  usage.providers = claudeAt(5);
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 1000).toISOString() });
  await initiative.tick();
  assert.deepEqual(sent, [{ id: "a1", text: nudgePrompt("The usage limit has reset.") }]);
});

test("a limit whose reset passed while the daemon can't answer is dropped: the story is nudged and a ready one starts", async () => {
  const { root, story, labels } = fixture("a1");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: root });
  const next = join(dirname(story), "02-next.md");
  writeFileSync(next, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const usage: { providers: unknown[] | null } = { providers: claudeAt(100) };
  const { api, created, sent } = fakePaseo([{ id: "a1", labels }], usage);
  api.listProjects = async () => [];
  api.createStoryWorkspace = async () => ({ id: "ws-new", directory: join(root, "wt2") });
  mkdirSync(join(root, "wt2"), { recursive: true });
  const initiative = createInitiativeLoop(async () => ({ ...DEFAULT_LOOP_CONFIG, parallel: 2 }), async () => FALLBACK_AGENT_CONFIG, noExtras, async () => "dm");
  initiative.rememberHost(api);
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker." });
  await initiative.tick();
  assert.deepEqual([sent, created], [[], []]);

  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    usage.providers = null;
    mock.timers.tick(2 * 3_600_000);
    await initiative.tick();
    await initiative.tick();
  } finally {
    mock.timers.reset();
  }

  assert.equal(sent.length, 1);
  assert.equal(storyMeta(story).paused_for, undefined);
  assert.equal(created.length, 1);
});

test("a story recovered from a given-up block once stays blocked when it blocks again in the same limit", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, { stalled: "It ended its turn without writing the step's marker.", cause_tally: "idle:2" });
  const usage: { providers: unknown[] | null } = { providers: claudeAt(10) };
  const { api } = fakePaseo([{ id: "a1", labels }], usage);
  const initiative = loop();
  initiative.rememberHost(api);
  await initiative.tick();
  assert.equal(storyMeta(story).block_kind, "step");

  usage.providers = claudeAt(100);
  await initiative.tick();
  assert.equal(storyMeta(story).status, "implementing");
  assert.ok(storyMeta(story).limit_recovered);

  writeFrontmatter(story, { status: "blocked", blocked_from: "implementing", block_kind: "step", block_cause: "idle", blocked_reason: "gave up", blocked_at: new Date().toISOString() });
  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
});

test("a given-up block from well before the limit started stays blocked", async () => {
  const { story, labels } = fixture("a1");
  writeFrontmatter(story, {
    status: "blocked",
    blocked_reason: "Implement: gave up.",
    blocked_from: "implementing",
    block_kind: "step",
    block_cause: "idle",
    blocked_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  });
  const { api } = fakePaseo([{ id: "a1", labels }], { providers: claudeAt(100) });
  const initiative = loop();
  initiative.rememberHost(api);

  await initiative.tick();

  assert.equal(storyMeta(story).status, "blocked");
  assert.equal(storyMeta(story).paused_until, undefined);
});

test("inside the hold window no new story starts, while a step already running is left alone", async () => {
  const { story, labels } = fixture("a1");
  const second = join(dirname(story), "02-next.md");
  writeFileSync(second, "---\nid: S2\ntitle: Next\nstatus: todo\n---\n\n## Goal\n\nLater.\n", "utf8");
  const { api, created } = fakePaseo([{ id: "a1", labels, status: "running" }]);
  const hour = new Date().getHours();
  const holding = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, parallel: 2, holdFrom: hour, holdUntil: (hour + 2) % 24 }),
    async () => FALLBACK_AGENT_CONFIG,
    noExtras,
  );
  holding.rememberHost(api);

  await holding.tick();

  assert.deepEqual(created, []);
  assert.equal(storyMeta(second).status, "todo");
  assert.equal(storyMeta(story).status, "implementing");
});

test("clearPause clears a pause whose reset has passed, and refuses before the reset or when there is none", async () => {
  const { root, story } = fixture("a1");
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const none = await loop().clearPause(ref);
  assert.ok(none.error, "no pause to clear");

  const future = new Date(Date.now() + 3_600_000).toISOString();
  writeFrontmatter(story, { paused_until: future, paused_for: "usage" });
  const before = readFileSync(story, "utf8");
  const early = await loop().clearPause(ref);
  assert.ok(early.error, "reset not passed");
  assert.equal(readFileSync(story, "utf8"), before);

  writeFrontmatter(story, { paused_until: new Date(Date.now() - 60_000).toISOString() });
  const cleared = await loop().clearPause(ref);
  assert.equal(cleared.error, null);
  const meta = storyMeta(story);
  assert.deepEqual([meta.paused_until, meta.paused_for], [undefined, undefined]);
});

test("retryStep with paused starts a fresh step for a non-blocked story whose pause has passed", async () => {
  const { root, story, labels } = fixture("a1");
  writeFrontmatter(story, { paused_until: new Date(Date.now() - 60_000).toISOString() });
  const { api, created } = fakePaseo([{ id: "a1", labels, status: "closed" }]);
  const ref = { repo: root, initiative: "demo", storyId: "S1" };

  const refused = await loop().retryStep(api, ref);
  assert.equal(refused.ok, false);
  assert.equal(created.length, 0);

  const result = await loop().retryStep(api, ref, { paused: true });

  assert.deepEqual(result, { ok: true, error: null, agentId: "n1" });
  assert.deepEqual(created.map((agent) => agent.labels["loop-step"]), ["implement"]);
  const meta = storyMeta(story);
  assert.deepEqual([meta.status, meta.agent, meta.paused_until], ["implementing", "n1", undefined]);
});
