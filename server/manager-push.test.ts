import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLAIN_CAUSE } from "../shared/block-cause";
import { fakeLoopHost, type FakeAgent } from "../test-support/fake-loop-host";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { readStoryFiles } from "./harness-layout";
import { createInitiativeLoop } from "./initiative-loop";
import { HEARTBEAT_MS, LOOP_MANAGER_LABEL, createManagerPush, storyEvents, type PushTarget } from "./manager-push";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const MANAGER: FakeAgent = { id: "m1", status: "idle", labels: { kind: "factory-manager" } };

// A repo with a factory whose manager.md names `manager`, one initiative (loop on) and one phase holding `stories`.
function repo(stories: Record<string, string>[], manager: string | null = "m1") {
  const root = mkdtempSync(join(tmpdir(), "push-repo-"));
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  if (manager !== null) {
    mkdirSync(join(root, ".harness", "factory"), { recursive: true });
    writeFileSync(join(root, ".harness", "factory", "manager.md"), `---\nagent: ${manager}\n---\n`, "utf8");
  }
  stories.forEach((fields, i) => {
    const lines = Object.entries(fields).map(([key, value]) => `${key}: ${value}`);
    writeFileSync(join(phase, "stories", `${String(i + 1).padStart(2, "0")}-story.md`), `---\n${lines.join("\n")}\n---\n\n## Goal\n`, "utf8");
  });
  const targets = (): PushTarget[] => [{ root, slug: "demo", stories: readStoryFiles(phase) }];
  return { root, phase, targets };
}

// A record that exists (empty), so a pass sends rather than seeding; `fresh` gives a path with no file yet.
const freshFile = () => join(mkdtempSync(join(tmpdir(), "push-state-")), "manager-push.json");
const stateFile = () => {
  const file = freshFile();
  writeFileSync(file, "{}", "utf8");
  return file;
};
const linesTo = (sent: { id: string; text: string }[], id = "m1") => sent.filter((item) => item.id === id).map((item) => item.text);

const capped = { id: "H10", title: "Cost meter", status: "blocked", block_kind: "cost-cap", blocked_reason: "cost cap ($5.89 of $5)", blocked_from: "implementing", blocked_at: "2026-12-10T11:00:00Z" };

test("each event type is sent once, as one [system] line naming the initiative, story and what to do", async () => {
  const { targets } = repo([
    capped,
    { id: "H11", title: "Permission", status: "blocked", waiting_on: "permission", blocked_reason: "Waiting on permission: Bash. Answer it in the session.", blocked_at: "2026-12-10T11:01:00Z", agent: "a2" },
    { id: "H12", title: "PR story", status: "pr-open", pr: "45", ci: "pending" },
    { id: "H13", title: "Merged story", status: "merged", pr: "44", merged_at: "2026-12-10T11:30:00Z" },
    { id: "H14", title: "Error story", status: "implementing", step: "implement", agent: "a5" },
  ]);
  const bag = fakeLoopHost([MANAGER, { id: "a2", status: "running", labels: { kind: "initiative-loop" } }, { id: "a5", status: "error", lastError: "provider crashed", labels: { kind: "initiative-loop" } }]);
  const push = createManagerPush(stateFile(), () => NOW);

  await push.schedule(bag.host, targets());
  const lines = linesTo(bag.sent);
  assert.deepEqual(lines, [
    "[system] demo H10 (Cost meter) blocked (cost-cap): cost cap ($5.89 of $5) — raise the cap or leave it stopped.",
    "[system] demo H11 (Permission) is waiting on permission: Bash — answer it in the session (agent a2).",
    "[system] demo H12 (PR story) opened PR #45 — CI is running; it needs you only if it blocks or waits for a merge.",
    "[system] demo H13 (Merged story) merged (PR #44) — nothing to do; the next ready story starts.",
    "[system] demo H14 (Error story) step agent a5 (implement) errored: provider crashed — the loop retries it; open the session if it keeps failing.",
  ]);
  assert.ok(bag.sent.every((item) => item.options?.activeTurnBehavior === "steer"));
  assert.deepEqual(bag.sent.map((item) => item.id), ["m1", "m1", "m1", "m1", "m1"], "nothing goes to a step agent");

  await push.schedule(bag.host, targets());
  assert.equal(bag.sent.length, 5, "a second tick resends nothing");
});

test("a repeat isn't resent after a restart, and a new block on the same story is", async () => {
  const { phase, targets } = repo([capped]);
  const file = stateFile();
  const bag = fakeLoopHost([MANAGER]);
  await createManagerPush(file, () => NOW).schedule(bag.host, targets());
  await createManagerPush(file, () => NOW + 60_000).schedule(bag.host, targets());
  assert.equal(bag.sent.length, 1);

  writeFileSync(
    join(phase, "stories", "01-story.md"),
    "---\nid: H10\ntitle: Cost meter\nstatus: blocked\nblock_kind: stuck\nblocked_reason: stuck: no edits for 8 turns\nblocked_at: 2026-12-10T11:50:00Z\n---\n",
    "utf8",
  );
  await createManagerPush(file, () => NOW + 120_000).schedule(bag.host, targets());
  assert.deepEqual(linesTo(bag.sent).slice(1), ["[system] demo H10 (Cost meter) blocked (stuck): stuck: no edits for 8 turns — resume the agent, restart the step or pause the story."]);
});

test("old merges, Leave stopped and the manager's own pause aren't news", async () => {
  const { targets } = repo([
    { id: "H1", status: "merged", merged_at: "2026-11-01T00:00:00Z" },
    { id: "H2", status: "blocked", block_kind: "cost-cap-left", blocked_reason: "cost cap", blocked_at: "2026-12-10T11:00:00Z" },
    { id: "H3", status: "blocked", block_kind: "manager-pause", blocked_reason: "paused", blocked_at: "2026-12-10T11:00:00Z" },
  ]);
  const bag = fakeLoopHost([MANAGER]);
  await createManagerPush(stateFile(), () => NOW).schedule(bag.host, targets());
  assert.deepEqual(bag.sent, []);
});

test("no manager means no send: no factory, a dead manager, or manager.md naming a step agent", async () => {
  const none = repo([capped], null);
  const bag = fakeLoopHost([MANAGER, { id: "s1", status: "running", labels: { kind: "initiative-loop" } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(bag.host, none.targets());
  assert.deepEqual(bag.sent, []);

  const archived = repo([capped], "gone");
  const dead = fakeLoopHost([{ id: "gone", status: "idle", archivedAt: "2026-12-09T00:00:00Z", labels: { kind: "factory-manager" } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(dead.host, archived.targets());
  assert.deepEqual(dead.sent, []);

  const step = repo([capped], "s1");
  await createManagerPush(stateFile(), () => NOW).schedule(bag.host, step.targets());
  assert.deepEqual(bag.sent, [], "a step agent is never the manager");
});

test("a session labelled loop-manager for the repo wins; a live factory-manager in the repo folder is adopted", async () => {
  const labelled = repo([capped], "m1");
  const bag = fakeLoopHost([MANAGER, { id: "human", status: "idle", labels: { [LOOP_MANAGER_LABEL]: labelled.root } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(bag.host, labelled.targets());
  assert.deepEqual(bag.sent.map((item) => item.id), ["human"]);

  const stale = repo([capped], "gone");
  const adopt = fakeLoopHost([{ id: "m9", status: "idle", cwd: stale.root, labels: { kind: "factory-manager" } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(adopt.host, stale.targets());
  assert.deepEqual(adopt.sent.map((item) => item.id), ["m9"]);
});

test("the heartbeat fires only after 45 quiet minutes while stories run, then waits another 45", async () => {
  const { targets } = repo([{ id: "H20", title: "Busy", status: "implementing", step: "implement", agent: "a1" }]);
  const bag = fakeLoopHost([MANAGER, { id: "a1", status: "running", labels: { kind: "initiative-loop" } }]);
  let now = NOW;
  const push = createManagerPush(stateFile(), () => now);
  await push.schedule(bag.host, targets());
  now = NOW + HEARTBEAT_MS - 60_000;
  await push.schedule(bag.host, targets());
  assert.deepEqual(bag.sent, [], "under 45 minutes: quiet");

  now = NOW + HEARTBEAT_MS;
  await push.schedule(bag.host, targets());
  assert.deepEqual(linesTo(bag.sent), ["[system] Loop heartbeat: 1 running — demo H20 implement."]);
  now += 60_000;
  await push.schedule(bag.host, targets());
  assert.equal(bag.sent.length, 1);

  // Nothing running: no heartbeat, however long it has been quiet.
  const idle = repo([{ id: "H21", status: "todo" }]);
  const quiet = fakeLoopHost([MANAGER]);
  let later = NOW;
  const idlePush = createManagerPush(stateFile(), () => later);
  await idlePush.schedule(quiet.host, idle.targets());
  later = NOW + 3 * HEARTBEAT_MS;
  await idlePush.schedule(quiet.host, idle.targets());
  assert.deepEqual(quiet.sent, []);
});

// The loop's tick, with its registry in a temp folder and the push next to it.
function tickLoop(registry: string, root: string, enabled: boolean, push = createManagerPush(join(registry, "..", "manager-push.json"))) {
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  writeFileSync(join(registry, "..", "manager-push.json"), "{}", "utf8");
  const loop = createInitiativeLoop(
    async () => ({ ...DEFAULT_LOOP_CONFIG, managerPush: enabled }),
    async () => FALLBACK_AGENT_CONFIG,
    async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    async () => null,
    undefined,
    undefined,
    undefined,
    async () => null,
    undefined,
    registry,
    push,
  );
  return { loop, push };
}

test("the tick pushes when the setting is on, and sends nothing when it is off", async () => {
  const { root } = repo([{ ...capped, blocked_at: new Date().toISOString() }]);
  const off = fakeLoopHost([MANAGER]);
  const offLoop = tickLoop(join(mkdtempSync(join(tmpdir(), "push-home-")), "loops.json"), root, false);
  offLoop.loop.rememberHost(off.host);
  await offLoop.loop.tick();
  await offLoop.push.settled();
  assert.deepEqual(off.sent, []);

  const on = fakeLoopHost([MANAGER]);
  const onLoop = tickLoop(join(mkdtempSync(join(tmpdir(), "push-home-")), "loops.json"), root, true);
  onLoop.loop.rememberHost(on.host);
  await onLoop.loop.tick();
  await onLoop.push.settled();
  assert.equal(linesTo(on.sent).length, 1);
  assert.match(linesTo(on.sent)[0], /^\[system\] demo H10 \(Cost meter\) blocked \(cost-cap\)/);
});

test("a send that throws doesn't break the tick, and is tried again on the next one", async () => {
  const { root } = repo([capped]);
  const bag = fakeLoopHost([MANAGER]);
  let fail = true;
  const delivered: string[] = [];
  const host = {
    ...bag.host,
    sendToStep: async (id: string, text: string) => {
      if (fail) throw new Error("daemon down");
      delivered.push(`${id}: ${text}`);
    },
  };
  const { loop, push } = tickLoop(join(mkdtempSync(join(tmpdir(), "push-home-")), "loops.json"), root, true);
  loop.rememberHost(host);
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    await loop.tick();
    await push.settled();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(delivered, []);

  fail = false;
  await loop.tick();
  await push.settled();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /^m1: \[system\] demo H10/);
});

// Runs `work` with console.warn captured, so expected failures stay out of the test output and can be checked.
async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    return { result: await work(), warnings };
  } finally {
    console.warn = warn;
  }
}

test("a send that outlasts its timeout and then lands is delivered only once", async () => {
  const { targets } = repo([capped]);
  const bag = fakeLoopHost([MANAGER]);
  const calls: string[] = [];
  const host = {
    ...bag.host,
    sendToStep: (id: string, text: string) => {
      calls.push(`${id}: ${text}`);
      return new Promise<void>((done) => setTimeout(done, 80));
    },
  };
  const push = createManagerPush(stateFile(), () => NOW, { sendMs: 10 });
  const first = await quietly(() => push.schedule(host, targets()));
  assert.equal(calls.length, 1);
  assert.ok(first.warnings.some((line) => /no answer/.test(line)), "the timeout is logged");

  // While it may still land, its manager gets nothing more.
  await push.schedule(host, targets());
  assert.equal(calls.length, 1);

  await push.drained();
  await push.schedule(host, targets());
  await push.schedule(host, targets());
  assert.equal(calls.length, 1, "the late delivery counts as told");
});

test("a send that times out and then fails is tried again once it settles", async () => {
  const { targets } = repo([capped]);
  const bag = fakeLoopHost([MANAGER]);
  let calls = 0;
  const host = {
    ...bag.host,
    sendToStep: () => {
      calls += 1;
      return calls === 1 ? new Promise<void>((_, fail) => setTimeout(() => fail(new Error("gone")), 40)) : Promise.resolve();
    },
  };
  const push = createManagerPush(stateFile(), () => NOW, { sendMs: 10 });
  await quietly(() => push.schedule(host, targets()));
  await push.drained();
  await push.schedule(host, targets());
  assert.equal(calls, 2);
  await push.schedule(host, targets());
  assert.equal(calls, 2);
});

test("a hung agent list ends the pass with a warning and doesn't stop the next one", async () => {
  const { targets } = repo([capped]);
  const bag = fakeLoopHost([MANAGER]);
  let hang = true;
  const host = {
    ...bag.host,
    listStepAgents: () => (hang ? new Promise<never>(() => undefined) : bag.host.listStepAgents()),
  };
  const push = createManagerPush(stateFile(), () => NOW, { daemonMs: 10 });
  const first = await quietly(() => push.schedule(host, targets()));
  assert.deepEqual(bag.sent, []);
  assert.ok(first.warnings.some((line) => /listStepAgents: no answer/.test(line)));

  hang = false;
  await push.schedule(host, targets());
  assert.equal(linesTo(bag.sent).length, 1);
});

test("with no record yet, what is already true is seeded without sending; a later block is sent", async () => {
  const { phase, targets } = repo([capped, { id: "H12", title: "PR story", status: "pr-open", pr: "45", ci: "pending" }]);
  const file = freshFile();
  const bag = fakeLoopHost([MANAGER]);
  await createManagerPush(file, () => NOW).schedule(bag.host, targets());
  assert.deepEqual(bag.sent, [], "no burst on the first run");
  assert.ok(JSON.parse(readFileSync(file, "utf8")).sent, "the record now exists");

  writeFileSync(
    join(phase, "stories", "03-story.md"),
    "---\nid: H13\ntitle: Later\nstatus: blocked\nblock_kind: step\nblocked_reason: implement failed\nblocked_at: 2026-12-10T11:59:00Z\n---\n",
    "utf8",
  );
  await createManagerPush(file, () => NOW).schedule(bag.host, targets());
  assert.deepEqual(linesTo(bag.sent), ["[system] demo H13 (Later) blocked (step): implement failed — retry or nudge it from the Control Room."]);
});

test("a corrupt record is logged and seeded afresh, with no burst", async () => {
  const { phase, targets } = repo([capped]);
  const file = freshFile();
  writeFileSync(file, "{not json", "utf8");
  const bag = fakeLoopHost([MANAGER]);
  const run = await quietly(() => createManagerPush(file, () => NOW).schedule(bag.host, targets()));
  assert.deepEqual(bag.sent, []);
  assert.ok(run.warnings.some((line) => /unreadable/.test(line)));
  assert.doesNotThrow(() => JSON.parse(readFileSync(file, "utf8")));

  writeFileSync(
    join(phase, "stories", "01-story.md"),
    "---\nid: H10\ntitle: Cost meter\nstatus: pr-open\npr: 46\nci: pending\n---\n",
    "utf8",
  );
  await createManagerPush(file, () => NOW).schedule(bag.host, targets());
  assert.equal(linesTo(bag.sent).length, 1);
});

test("a repo whose manager can't be read doesn't stop another repo's push", async () => {
  const bad = repo([capped], "unknown");
  const good = repo([capped], "m1");
  const bag = fakeLoopHost([MANAGER]);
  const host = {
    ...bag.host,
    refreshSession: async (id: string) => {
      if (id === "unknown") throw new Error("daemon hiccup");
      return bag.host.refreshSession(id);
    },
  };
  const run = await quietly(() => createManagerPush(stateFile(), () => NOW).schedule(host, [...bad.targets(), ...good.targets()]));
  assert.deepEqual(bag.sent.map((item) => item.id), ["m1"]);
  assert.ok(run.warnings.some((line) => /couldn't find the manager/.test(line)));
});

test("a label or folder that differs from the repo root only in case or slash direction still matches", async () => {
  const flip = (path: string) => (path.includes("\\") ? path.replace(/\\/g, "/") : path.replace(/\//g, "\\")).toUpperCase();
  const labelled = repo([capped], null);
  const byLabel = fakeLoopHost([{ id: "human", status: "idle", labels: { [LOOP_MANAGER_LABEL]: `${flip(labelled.root)}/` } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(byLabel.host, labelled.targets());
  assert.deepEqual(byLabel.sent.map((item) => item.id), ["human"]);

  const folder = repo([capped], "gone");
  const byCwd = fakeLoopHost([{ id: "m9", status: "idle", cwd: flip(folder.root), labels: { kind: "factory-manager" } }]);
  await createManagerPush(stateFile(), () => NOW).schedule(byCwd.host, folder.targets());
  assert.deepEqual(byCwd.sent.map((item) => item.id), ["m9"]);
});

test("a block with a recorded cause names it in plain words, and the key stays the same", async () => {
  // Arrange
  const { targets } = repo([{ ...capped, block_cause: "cost-ceiling" }]);
  const bag = fakeLoopHost([MANAGER]);
  const push = createManagerPush(stateFile(), () => NOW);

  // Act
  await push.schedule(bag.host, targets());

  // Assert
  assert.deepEqual(linesTo(bag.sent), [`[system] demo H10 (Cost meter) blocked (${PLAIN_CAUSE["cost-ceiling"]}): cost cap ($5.89 of $5) — raise the cap or leave it stopped.`]);
  assert.equal(storyEvents("demo", { id: "H10", path: "", meta: { ...capped, block_cause: "cost-ceiling" } as Record<string, string> }, undefined, NOW)[0].key, "blocked:cost-cap:2026-12-10T11:00:00Z");
});

test("a filed subtraction story is told to the manager once; other todo stories are not news", async () => {
  // Arrange: one todo story the subtraction gate filed, one ordinary todo story
  const { targets } = repo([
    { id: "H20", title: "Subtract: Meter", status: "todo", shape: "subtract", discovered_from: "subtraction-gate" },
    { id: "H21", title: "Ordinary", status: "todo", discovered_from: "H10" },
  ]);
  const bag = fakeLoopHost([MANAGER]);
  const push = createManagerPush(stateFile(), () => NOW);

  // Act
  await push.schedule(bag.host, targets());
  await push.schedule(bag.host, targets());

  // Assert: one line, for the filed story only, and no resend on the second pass
  assert.deepEqual(linesTo(bag.sent), ["[system] demo H20 (Subtract: Meter) was filed by the subtraction gate: the phase is over its line, and this story must merge net-negative."]);
});
