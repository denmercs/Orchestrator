import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ContextConfig } from "../shared/context";
import type { TelemetryRow } from "./context-telemetry";
import { createContextWatch, paseoPort, type LoopHandover, type TurnEnded, type WatchAgent, type WatchPort } from "./context-watch";
import type { ContextWatchSnapshot, ContextWatchStore } from "./context-watch-store";

const HALF: ContextConfig["default"] = { warn: 50, act: 75, mode: "fresh" };
const CONFIG: ContextConfig = { default: HALF, plan: HALF, implement: { ...HALF, mode: "compact" }, review: HALF, autoCompact: false };
// The implement step compacts in place, so an auto compact sends /compact.
const IMPLEMENT = { "loop-step": "implement" };
const NONE: ContextWatchSnapshot = { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] };

const agentAt = (used: number, extra: Partial<WatchAgent> = {}): WatchAgent => ({
  usage: { contextWindowUsedTokens: used, contextWindowMaxTokens: 200_000 },
  commands: [{ name: "compact" }],
  labels: {},
  model: null,
  costUsd: null,
  running: false,
  pendingPermissions: false,
  ...extra,
});

// An in-memory store that keeps what was saved, as a deep copy like a file would.
function fakeStore(initial: ContextWatchSnapshot = NONE) {
  let saved: ContextWatchSnapshot = structuredClone(initial);
  const store: ContextWatchStore = {
    load: () => structuredClone(saved),
    save: (snapshot) => {
      saved = structuredClone(snapshot);
    },
  };
  return { store, saved: () => saved };
}

function setup(agents: Record<string, WatchAgent>, options: { autoCompact?: boolean; live?: () => Promise<Set<string> | null> } = {}) {
  const rows: TelemetryRow[] = [];
  const sent: string[] = [];
  const port: WatchPort = {
    readAgent: async (id) => agents[id] ?? null,
    send: async (_id, text) => void sent.push(text),
    record: async (row) => void rows.push(row),
    policy: async () => CONFIG,
    autoCompact: async () => options.autoCompact ?? false,
    now: () => "2026-12-12T12:00:00.000Z",
    fresh: {
      session: async () => ({ workspaceId: "w", cwd: "/w", config: { provider: "claude" }, title: "T", labels: {}, running: false }),
      handoff: async () => undefined,
      create: async () => "new1",
      archive: async () => undefined,
      loopPrompt: async () => null,
      handOver: async () => undefined,
    },
    stepActive: async () => true,
    ...(options.live ? { liveAgents: options.live } : {}),
  };
  return { port, rows, sent };
}

const turn = (id: string, turnId: string | null = null, timeline: TurnEnded["timeline"] = []): TurnEnded => ({
  agent: { id, provider: "claude" },
  turnId,
  timeline,
  outcome: { kind: "completed" },
});

const events = (rows: TelemetryRow[]) => rows.map((row) => row.event);

test("after a restart the pill shows the last reading and a warning already given is not given again", async () => {
  // Arrange: watch A warns amber (60%) for a1
  const first = setup({ a1: agentAt(120_000) });
  const { store } = fakeStore();
  await createContextWatch(first.port, store).onTurnEnded(turn("a1", "t1"));
  assert.deepEqual(events(first.rows), ["turn", "warning"]);

  // Act: restart; watch B starts from what A saved
  const second = setup({ a1: agentAt(120_000) });
  const b = createContextWatch(second.port, store);
  const [status] = await b.sessions(["a1"]);

  // Assert: the reading and the memory are there before any turn end
  assert.equal(status?.reading.used, 120_000);
  assert.deepEqual(status?.warned, ["amber"]);

  // Assert: another amber turn end writes no new warning row
  await b.onTurnEnded(turn("a1", "t2"));
  assert.deepEqual(events(second.rows), ["turn"]);
});

test("a fresh compact begun before the restart still writes its compact.fresh row", async () => {
  // Arrange: watch A starts a fresh compact of a1 at 120k; the new session is new1
  const first = setup({ a1: agentAt(120_000) });
  const { store } = fakeStore();
  const a = createContextWatch(first.port, store);
  const result = await a.act({ agentId: "a1", action: "fresh" });
  assert.equal(result.agentId, "new1");

  // Act: restart, then the new session's first turn end arrives
  const second = setup({ new1: agentAt(10_000) });
  await createContextWatch(second.port, store).onTurnEnded(turn("new1", "t1"));

  // Assert: the row counts the old session's reading as preTokens
  const row = second.rows.find((r) => r.event === "compact.fresh");
  assert.equal(row?.preTokens, 120_000);
});

test("an auto compact in flight at the restart still tags its compaction row as auto", async () => {
  // Arrange: watch A sees a red turn end with auto-compact on, so it sends /compact and marks a1
  const first = setup({ a1: agentAt(170_000, { labels: IMPLEMENT }) }, { autoCompact: true });
  const { store } = fakeStore();
  const a = createContextWatch(first.port, store);
  await a.onTurnEnded(turn("a1", "t1"));
  assert.equal(first.sent.length, 1);
  assert.match(first.sent[0] ?? "", /^\/compact/);

  // Act: restart, then the compacted turn end arrives
  const second = setup({ a1: agentAt(30_000, { labels: IMPLEMENT }) }, { autoCompact: true });
  const b = createContextWatch(second.port, store);
  await b.onTurnEnded(turn("a1", "t2", [{ type: "compaction", status: "completed", preTokens: 170_000 }]));

  // Assert
  const row = second.rows.find((r) => r.event === "compact.native");
  assert.equal(row?.trigger, "auto");
});

test("a turn end replayed after the restart is not counted twice", async () => {
  // Arrange: the same turn id is seen by the first watch, then again after the "restart"
  const first = setup({ a1: agentAt(40_000) });
  const { store } = fakeStore();
  await createContextWatch(first.port, store).onTurnEnded(turn("a1", "t1"));
  const second = setup({ a1: agentAt(40_000) });

  // Act
  await createContextWatch(second.port, store).onTurnEnded(turn("a1", "t1"));

  // Assert: only the first run wrote a turn row
  assert.deepEqual(events(first.rows), ["turn"]);
  assert.deepEqual(events(second.rows), []);
});

test("a failing save is logged and never breaks the turn end", async () => {
  // Arrange: a store whose save always throws
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const run = setup({ a1: agentAt(40_000) });
    const watch = createContextWatch(run.port, {
      load: () => NONE,
      save: () => {
        throw new Error("disk full");
      },
    });

    // Act
    await watch.onTurnEnded(turn("a1", "t1"));

    // Assert: the turn row was still written, and the failure was logged
    assert.deepEqual(events(run.rows), ["turn"]);
    assert.match(logged.join("\n"), /context watch save failed/);
  } finally {
    console.warn = warn;
  }
});

// A snapshot with entries for a1 (kept) and gone1 (not in Paseo any more) in every map.
const STALE: ContextWatchSnapshot = {
  version: 1,
  sessions: {
    a1: { provider: "claude", reading: null, memory: { warned: [], mode: "normal", auto: "armed" }, lastTurnId: null },
    gone1: { provider: "claude", reading: null, memory: { warned: ["amber"], mode: "normal", auto: "armed" }, lastTurnId: null },
  },
  pendingFresh: { a1: { used: 1 }, gone1: { used: 2 } },
  autoPending: ["a1", "gone1"],
};

test("on first use, sessions Paseo no longer has are dropped everywhere and the result is saved", async () => {
  // Arrange
  const run = setup({ a1: agentAt(40_000), gone1: agentAt(40_000) }, { live: async () => new Set(["a1"]) });
  const { store, saved } = fakeStore(STALE);
  const watch = createContextWatch(run.port, store);

  // Act
  await watch.sessions(["a1"]);

  // Assert: gone1 left sessions, pendingFresh and autoPending; a1 stayed
  assert.deepEqual(Object.keys(saved().sessions), ["a1"]);
  assert.deepEqual(Object.keys(saved().pendingFresh), ["a1"]);
  assert.deepEqual(saved().autoPending, ["a1"]);
});

test("while Paseo is not connected nothing is dropped, and it is asked again on the next use", async () => {
  // Arrange: not connected for the first use, connected for the second
  const answers: (Set<string> | null)[] = [null, new Set(["a1"])];
  let asked = 0;
  const run = setup({ a1: agentAt(40_000) }, { live: async () => answers[asked++] ?? null });
  const { store, saved } = fakeStore(STALE);
  const watch = createContextWatch(run.port, store);

  // Act + Assert: first use, Paseo not connected
  await watch.sessions(["a1"]);
  assert.equal(asked, 1);
  assert.deepEqual(Object.keys(saved().sessions).sort(), ["a1", "gone1"]);

  // Act + Assert: second use prunes, and a third does not ask again
  await watch.sessions(["a1"]);
  assert.equal(asked, 2);
  assert.deepEqual(Object.keys(saved().sessions), ["a1"]);
  await watch.sessions(["a1"]);
  assert.equal(asked, 2);
});

test("paseoPort.liveAgents: reads every page, so a session on a later page is not pruned", async () => {
  // Arrange: two pages of live agents
  const pages = [
    { entries: [{ agent: { id: "a" } }], pageInfo: { hasMore: true, nextCursor: "c1" } },
    { entries: [{ agent: { id: "b" } }], pageInfo: { hasMore: false, nextCursor: null } },
  ];
  const cursors: (string | undefined)[] = [];
  const api = {
    agents: {
      list: async (options: { page?: { cursor?: string } }) => {
        cursors.push(options.page?.cursor);
        return pages[cursors.length - 1];
      },
    },
  } as unknown as PluginHandlerContext["paseo"];
  const port = paseoPort(() => api, async () => CONFIG, async () => false, {} as LoopHandover);

  // Act
  const live = await port.liveAgents?.();

  // Assert
  assert.deepEqual([...(live ?? [])].sort(), ["a", "b"]);
  assert.deepEqual(cursors, [undefined, "c1"]);
});
