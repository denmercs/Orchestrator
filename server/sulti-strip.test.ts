import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_ROUTER } from "./sulti-router";
import { chatMessages, createSultiStrip, latestReply } from "./sulti-strip";

const said = (text: string, timestamp: string) => ({ item: { type: "assistant_message", text }, timestamp });
const typed = (text: string, timestamp: string) => ({ item: { type: "user_message", text }, timestamp });
const tool = (timestamp: string) => ({ item: { type: "tool_call", status: "completed" }, timestamp });

test("latestReply returns the last assistant message and when it was said", () => {
  const entries = [said("First.", "2026-11-09T10:00:00Z"), typed("And?", "2026-11-09T10:01:00Z"), said("Second.", "2026-11-09T10:02:00Z")];
  assert.deepEqual(latestReply(entries), { text: "Second.", at: "2026-11-09T10:02:00Z" });
});

test("latestReply skips tool calls and user messages after the last reply", () => {
  const entries = [said("Done.", "2026-11-09T10:00:00Z"), tool("2026-11-09T10:01:00Z"), typed("Thanks", "2026-11-09T10:02:00Z")];
  assert.deepEqual(latestReply(entries), { text: "Done.", at: "2026-11-09T10:00:00Z" });
});

test("latestReply is null when there is no assistant message", () => {
  assert.equal(latestReply([typed("Hello", "2026-11-09T10:00:00Z"), tool("2026-11-09T10:01:00Z")]), null);
  assert.equal(latestReply([]), null);
});

test("latestReply includes a factory [system] steer when it is the newest line", () => {
  const system = typed("[system] orchestrator factory: PR merged.", "2026-11-09T10:03:00Z");
  const entries = [said("Earlier.", "2026-11-09T10:00:00Z"), system];
  assert.deepEqual(latestReply(entries), { text: system.item.text, at: "2026-11-09T10:03:00Z" });
});

test("latestReply prefers a newer assistant reply over an older factory steer", () => {
  const entries = [
    typed("[system] orchestrator factory: ready.", "2026-11-09T10:00:00Z"),
    said("On it.", "2026-11-09T10:01:00Z"),
  ];
  assert.deepEqual(latestReply(entries), { text: "On it.", at: "2026-11-09T10:01:00Z" });
});

test("latestReply gives a null time for a reply with no timestamp", () => {
  assert.deepEqual(latestReply([{ item: { type: "assistant_message", text: "Hi." } }]), { text: "Hi.", at: null });
});

test("read gives the Sulti id with its latest reply and when", async () => {
  const strip = createSultiStrip({
    sulti: async () => "sulti-1",
    timeline: async (id) => (id === "sulti-1" ? [said("Hello.", "2026-11-09T10:00:00Z")] : []),
    route: async () => ({ spoken: [], note: null }),
  });
  assert.deepEqual(await strip.read(), { sultiId: "sulti-1", reply: "Hello.", at: "2026-11-09T10:00:00Z", error: null });
});

test("read gives null reply when the timeline holds none", async () => {
  const strip = createSultiStrip({ sulti: async () => "sulti-1", timeline: async () => [], route: async () => ({ spoken: [], note: null }) });
  assert.deepEqual(await strip.read(), { sultiId: "sulti-1", reply: null, at: null, error: null });
});

test("read gives the error text and nulls when sulti() fails, and never throws", async () => {
  const strip = createSultiStrip({
    sulti: async () => {
      throw new Error("no paseo");
    },
    timeline: async () => [],
    route: async () => ({ spoken: [], note: null }),
  });
  assert.deepEqual(await strip.read(), { sultiId: null, reply: null, at: null, error: "no paseo" });
});

test("read keeps the Sulti id and gives the error text when the timeline fails", async () => {
  const strip = createSultiStrip({
    sulti: async () => "sulti-1",
    timeline: async () => {
      throw new Error("timeline down");
    },
    route: async () => ({ spoken: [], note: null }),
  });
  assert.deepEqual(await strip.read(), { sultiId: "sulti-1", reply: null, at: null, error: "timeline down" });
});

test("send routes typed text under the dashboard router and returns the result", async () => {
  const calls: unknown[][] = [];
  const strip = createSultiStrip({
    sulti: async () => "sulti-1",
    timeline: async () => [],
    route: async (...args) => {
      calls.push(args);
      return { spoken: ["On it."], note: "Switched." };
    },
  });
  assert.deepEqual(await strip.send("status please"), { spoken: ["On it."], note: "Switched." });
  assert.deepEqual(calls, [[DASHBOARD_ROUTER, "status please", undefined, { typed: true }]]);
});

test("send rejects blank text without routing", async () => {
  let routed = 0;
  const strip = createSultiStrip({
    sulti: async () => "sulti-1",
    timeline: async () => [],
    route: async () => {
      routed++;
      return { spoken: [], note: null };
    },
  });
  await assert.rejects(() => strip.send("   "));
  await assert.rejects(() => strip.send(""));
  assert.equal(routed, 0);
});

const noRoute = async () => ({ spoken: [], note: null });

// The panel must read as the conversation: chat turns in order, tool noise out.
test("chatMessages keeps user, assistant and [system] steers oldest first and drops tool calls", () => {
  const entries = [
    typed("Hi", "t1"),
    tool("t2"),
    said("Hello.", "t3"),
    typed("[system] orchestrator factory: ready.", "t4"),
  ];
  assert.deepEqual(chatMessages(entries), [
    { role: "user", text: "Hi" },
    { role: "assistant", text: "Hello." },
    { role: "system", text: "[system] orchestrator factory: ready." },
  ]);
});

// Arrange more entries than the limit; assert the newest survive, so the bottom of the panel is current.
test("chatMessages keeps only the last N messages", () => {
  const entries = Array.from({ length: 5 }, (_, i) => typed(`m${i}`, `t${i}`));
  assert.deepEqual(chatMessages(entries, 2).map((m) => m.text), ["m3", "m4"]);
  assert.equal(chatMessages(Array.from({ length: 60 }, (_, i) => typed(`m${i}`, "t"))).length, 50);
});

// One huge message must not bloat the RPC payload or the panel.
test("chatMessages cuts text over 4000 characters with an ellipsis", () => {
  const [long, exact] = chatMessages([said("x".repeat(5000), "t1"), said("y".repeat(4000), "t2")]);
  assert.equal(long.text, `${"x".repeat(4000)}…`);
  assert.equal(exact.text, "y".repeat(4000));
});

// Empty and tool-only timelines must reach the empty state, not crash.
test("chatMessages gives [] for no entries or only tool calls", () => {
  assert.deepEqual(chatMessages([]), []);
  assert.deepEqual(chatMessages([tool("t1")]), []);
});

// The panel read returns the session id with the mapped messages and no error.
test("messages gives the Sulti id and its chat messages", async () => {
  const strip = createSultiStrip({ sulti: async () => "sulti-1", timeline: async () => [typed("Hi", "t1"), said("Hello.", "t2")], route: noRoute });
  assert.deepEqual(await strip.messages(), {
    sultiId: "sulti-1",
    messages: [
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello." },
    ],
    error: null,
  });
});

// A failing Paseo shows inline as text; the poll must never throw.
test("messages gives the error text and never throws when sulti() or the timeline fails", async () => {
  const noSulti = createSultiStrip({
    sulti: async () => {
      throw new Error("no paseo");
    },
    timeline: async () => [],
    route: noRoute,
  });
  assert.deepEqual(await noSulti.messages(), { sultiId: null, messages: [], error: "no paseo" });
  const noTimeline = createSultiStrip({
    sulti: async () => "sulti-1",
    timeline: async () => {
      throw new Error("timeline down");
    },
    route: noRoute,
  });
  assert.deepEqual(await noTimeline.messages(), { sultiId: "sulti-1", messages: [], error: "timeline down" });
});
