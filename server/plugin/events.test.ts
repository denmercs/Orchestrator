import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { LoopTurnEnded } from "../../shared/loop-host";
import type { RpcDeps } from "../rpc/deps";
import { registerEvents } from "./events";

type Paseo = PluginHandlerContext["paseo"];
type TurnEvent = Parameters<Parameters<PluginServerContext["on"]>[1]>[0];

const FETCHED = [
  { type: "user_message", text: "go" },
  { type: "tool_call", name: "edit", detail: { type: "edit" } },
  { type: "assistant_message", text: "done" },
];

// A fake Paseo whose agent timeline is one page; `refetches` counts the timeline reads.
function fakePaseo(page: { entries: unknown[]; error?: string | null }) {
  const refetches: unknown[] = [];
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => null,
        timeline: {
          refetch: async (query: unknown) => {
            refetches.push(query);
            return { error: null, startCursor: null, hasOlder: false, ...page };
          },
        },
      }),
    },
  } as unknown as Paseo;
  return { paseo, refetches };
}

// Registers the events on a fake plugin server and returns the captured `agent.turn_ended` handler and what each reader received.
function wired() {
  const seatGot: Array<{ timeline: readonly unknown[] }> = [];
  const handlers: Record<string, (event: unknown, ctx: { paseo: Paseo }) => unknown> = {};
  const server = {
    on: (name: string, handler: (event: unknown, ctx: { paseo: Paseo }) => unknown) => {
      handlers[name] = handler;
      return () => {};
    },
    before: () => () => {},
  } as unknown as PluginServerContext;
  const loopGot: LoopTurnEnded[] = [];
  const watchGot: Array<{ timeline: readonly unknown[] }> = [];
  const rpc = {
    handles: {},
    connection: { rememberPaseo: () => {} },
    contextWatch: { onTurnEnded: async (event: { timeline: readonly unknown[] }) => void watchGot.push(event) },
    loop: { rememberPaseo: () => {}, onTurnEnded: async () => {} },
    initiativeLoop: { onTurnEnded: async (_host: unknown, event: LoopTurnEnded) => void loopGot.push(event) },
    readPipeline: async () => ({}),
    readAgentConfig: async () => ({}),
    readHarness: async () => ({}),
    readLoopConfig: async () => ({}),
  } as unknown as RpcDeps;
  const memoryReplay = { pendingAgents: () => [] } as unknown as Parameters<typeof registerEvents>[1]["memoryReplay"];
  registerEvents(server, {
    rpc,
    memoryReplay,
    readMcpExclude: async () => [],
    factorySeat: (async (_paseo: unknown, event: { timeline: readonly unknown[] }) => void seatGot.push(event)) as unknown as NonNullable<
      Parameters<typeof registerEvents>[1]["factorySeat"]
    >,
  });
  return { turnEnded: handlers["agent.turn_ended"]!, loopGot, watchGot, seatGot };
}

const turnEnd = { agent: { id: "agent-1", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" }, timeline: [] } as unknown as TurnEvent;

// The fire-and-forget branches settle on later ticks.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a turn end hands the fetched timeline to the initiative loop and the context watch with one fetch", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { turnEnded, loopGot, watchGot } = wired();
  const { paseo, refetches } = fakePaseo({ entries: FETCHED.map((item) => ({ item })) });

  turnEnded(turnEnd, { paseo });
  await settle();

  assert.deepEqual(loopGot.map((event) => event.timeline), [FETCHED]);
  assert.deepEqual(watchGot.map((event) => event.timeline), [FETCHED]);
  // One turn end, one timeline read, shared by both readers.
  assert.equal(refetches.length, 1);
});

test("a turn end hands the fetched timeline to the factory seat too, still with one fetch", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { turnEnded, loopGot, watchGot, seatGot } = wired();
  const { paseo, refetches } = fakePaseo({ entries: FETCHED.map((item) => ({ item })) });

  turnEnded(turnEnd, { paseo });
  await settle();

  assert.deepEqual(seatGot.map((event) => event.timeline), [FETCHED]);
  // The loop and the context watch still get it, from the same single read.
  assert.equal(loopGot.length, 1);
  assert.equal(watchGot.length, 1);
  assert.equal(refetches.length, 1);
});

test("a failed timeline fetch gives every reader an empty timeline, with one fetch", async (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  const { turnEnded, loopGot, watchGot, seatGot } = wired();
  const { paseo, refetches } = fakePaseo({ entries: [], error: "boom" });

  turnEnded(turnEnd, { paseo });
  await settle();

  assert.deepEqual(loopGot.map((event) => event.timeline), [[]]);
  assert.deepEqual(watchGot.map((event) => event.timeline), [[]]);
  assert.deepEqual(seatGot.map((event) => event.timeline), [[]]);
  assert.equal(refetches.length, 1);
});
