import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeLoopHost, type FakeAgent } from "../test-support/fake-loop-host";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { readStoryFiles } from "./harness-layout";
import { createInitiativeLoop } from "./initiative-loop";
import { HEARTBEAT_MS, LOOP_MANAGER_LABEL, createManagerPush, type PushTarget } from "./manager-push";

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

const stateFile = () => join(mkdtempSync(join(tmpdir(), "push-state-")), "manager-push.json");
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
