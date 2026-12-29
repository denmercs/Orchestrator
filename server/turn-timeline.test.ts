import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { fetchTimeline, turnEndTimeline, withTimeline } from "./turn-timeline";

type Paseo = PluginHandlerContext["paseo"];
type Query = { direction?: string; cursor?: unknown; limit?: number; projection?: string };

// A fake Paseo whose agent timeline is served page by page; `asked` records every refetch.
function paseoServing(pages: Array<{ entries: unknown[]; startCursor: unknown; hasOlder: boolean; error?: string | null }>) {
  const asked: Array<{ id: string; query: Query }> = [];
  const paseo = {
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async (query: Query) => {
            asked.push({ id, query });
            const page = pages[asked.length - 1];
            return { error: null, ...page };
          },
        },
      }),
    },
  } as unknown as Paseo;
  return { paseo, asked };
}

test("fetchTimeline pages back from the tail and returns every item oldest first", async () => {
  const { paseo, asked } = paseoServing([
    { entries: [{ item: { type: "tool_call", name: "c" } }, { item: { type: "tool_call", name: "d" } }], startCursor: { seq: 3 }, hasOlder: true },
    { entries: [{ item: { type: "user_message", text: "a" } }, { item: { type: "tool_call", name: "b" } }], startCursor: { seq: 1 }, hasOlder: false },
  ]);

  const items = await fetchTimeline(paseo, "agent-1");

  assert.deepEqual(
    items.map((item) => ("name" in item ? item.name : item.type)),
    ["user_message", "b", "c", "d"],
  );
  // The first call takes the tail, the second the page before the first page's start cursor.
  assert.equal(asked.length, 2);
  assert.equal(asked[0]?.id, "agent-1");
  assert.equal(asked[0]?.query.direction, "tail");
  assert.equal(asked[1]?.query.direction, "before");
  assert.deepEqual(asked[1]?.query.cursor, { seq: 3 });
  assert.ok(asked.every((call) => call.query.projection === "projected"));
});

test("fetchTimeline gives an empty list when the fetch throws or the daemon reports an error", async () => {
  const throwing = { agents: { ref: () => ({ timeline: { refetch: async () => Promise.reject(new Error("daemon down")) } }) } } as unknown as Paseo;
  assert.deepEqual(await fetchTimeline(throwing, "agent-1"), []);

  const { paseo } = paseoServing([{ entries: [{ item: { type: "tool_call", name: "x" } }], startCursor: null, hasOlder: false, error: "timeline unavailable" }]);
  assert.deepEqual(await fetchTimeline(paseo, "agent-1"), []);
});

test("fetchTimeline stops at the page cap and keeps the newest items", async () => {
  const pages = Array.from({ length: 30 }, (_, n) => ({ entries: [{ item: { type: "tool_call", name: `p${n}` } }], startCursor: { seq: n }, hasOlder: true }));
  const { paseo, asked } = paseoServing(pages);

  const items = await fetchTimeline(paseo, "agent-1");

  assert.equal(asked.length, 20);
  assert.equal(items.length, 20);
  // Page 0 is the tail (newest), so it is the last item.
  assert.equal("name" in items[19]! ? items[19].name : "", "p0");
});

const turnEnd = (timeline: unknown[]) =>
  ({ agent: { id: "a1", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" }, timeline }) as unknown as Parameters<typeof withTimeline>[0];

test("withTimeline fills an event whose timeline is empty with the fetched items", async () => {
  const fetched = [{ type: "tool_call", name: "read" }];

  const filled = await withTimeline(turnEnd([]), async () => fetched as never);

  assert.deepEqual(filled.timeline, fetched);
  assert.equal(filled.agent.id, "a1");
  assert.equal(filled.turnId, "t1");
});

test("withTimeline leaves an event that already has a timeline alone and does not fetch", async () => {
  const event = turnEnd([{ type: "user_message", text: "hi" }]);
  let fetches = 0;

  const result = await withTimeline(event, async () => {
    fetches += 1;
    return [];
  });

  assert.equal(result, event);
  assert.equal(fetches, 0);
});

test("turnEndTimeline fetches once for three callers and hands them all the same filled event", async () => {
  const fetched = [{ type: "tool_call", name: "edit" }];
  let fetches = 0;
  const filled = turnEndTimeline(turnEnd([]), async () => {
    fetches += 1;
    return fetched as never;
  });

  // Three readers (context watch, loop, factory seat) ask for the event in the same turn end.
  const [a, b, c] = await Promise.all([filled(), filled(), filled()]);

  assert.equal(fetches, 1);
  assert.deepEqual(a.timeline, fetched);
  assert.equal(a, b);
  assert.equal(b, c);
  // A caller arriving after the first has settled still gets the same event.
  assert.equal(await filled(), a);
  assert.equal(fetches, 1);
});

test("turnEndTimeline never fetches for an event that already carries items", async () => {
  const event = turnEnd([{ type: "user_message", text: "hi" }]);
  let fetches = 0;
  const filled = turnEndTimeline(event, async () => {
    fetches += 1;
    return [];
  });

  assert.equal(await filled(), event);
  assert.equal(fetches, 0);
});

test("turnEndTimeline gives an empty timeline when the fetch rejects, to every caller", async () => {
  const filled = turnEndTimeline(turnEnd([]), async () => Promise.reject(new Error("daemon down")));

  const [a, b] = await Promise.all([filled(), filled()]);

  assert.deepEqual(a.timeline, []);
  assert.equal(a, b);
  assert.equal(a.agent.id, "a1");
});
