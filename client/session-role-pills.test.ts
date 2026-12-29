import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { contributeSessionRolePills } from "./session-role-pills";

type Button = { label: string };
type Reg = { id: string; workspaceId: string; agentId: string; label: string; removed: boolean };
type Snapshot = (message: { entries: unknown[] }) => void;
type Update = (message: unknown) => void;

const agent = (id: string, workspaceId: string, extra: Record<string, unknown> = {}) => ({
  id,
  workspaceId,
  title: id,
  status: "idle",
  labels: {},
  ...extra,
});

// A fake Paseo client that records composer pills.
function setup(initial: unknown[]) {
  const regs: Reg[] = [];
  let snapshot: Snapshot = () => {};
  let update: Update = () => {};
  const client = {
    paseo: {
      agents: {
        list: async () => ({
          entries: initial.map((a) => ({ agent: a })),
          subscription: {
            subscribe: (handlers: { snapshot: Snapshot; update: Update }) => {
              snapshot = handlers.snapshot;
              update = handlers.update;
            },
            release: async () => {},
          },
        }),
      },
    },
    rpc: async () => [],
    openSurface() {},
    addComposerPill(input: { id: string; workspaceId: string; agentId: string; button: Button }) {
      const reg: Reg = { id: input.id, workspaceId: input.workspaceId, agentId: input.agentId, label: input.button.label, removed: false };
      regs.push(reg);
      return {
        update: (button: Button) => {
          reg.label = button.label;
        },
        remove: () => {
          reg.removed = true;
        },
      };
    },
  } as unknown as PluginClientContext;
  const stop = contributeSessionRolePills(client);
  const pills = (id: string) => regs.filter((r) => r.id === id && !r.removed);
  return {
    stop,
    pills,
    snapshot: (agents: unknown[]) => snapshot({ entries: agents.map((a) => ({ agent: a })) }),
    upsert: (a: unknown) => update({ type: "agent_update", payload: { kind: "upsert", agent: a } }),
    remove: (agentId: string) => update({ type: "agent_update", payload: { kind: "remove", agentId } }),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("every session in a workspace gets a context pill, and one with no workspace gets none", async () => {
  const t = setup([agent("a1", "w1"), agent("a2", "w2"), agent("a3", "")]);
  await flush();
  assert.deepEqual(t.pills("session-context").map((p) => [p.agentId, p.workspaceId]), [["a1", "w1"], ["a2", "w2"]]);
  t.stop();
});

test("a re-delivered session list keeps the same pills", async () => {
  const t = setup([agent("a1", "w1"), agent("a2", "w1")]);
  await flush();
  const before = t.pills("session-context");
  t.snapshot([agent("a1", "w1"), agent("a2", "w1")]);
  assert.deepEqual(t.pills("session-context"), before, "same registrations, none removed or re-added");
  t.stop();
});

test("a session that moves workspace gets its pill there", async () => {
  const t = setup([agent("a1", "w1")]);
  await flush();
  t.upsert(agent("a1", "w2"));
  assert.deepEqual(t.pills("session-context").map((p) => p.workspaceId), ["w2"]);
  t.stop();
});

test("a removed session loses only its own pills", async () => {
  const t = setup([agent("a1", "w1"), agent("a2", "w1")]);
  await flush();
  t.remove("a1");
  assert.deepEqual(t.pills("session-context").map((p) => p.agentId), ["a2"]);
  t.stop();
});

test("a session that spawned another is tagged Harness, and the spawned one Worker", async () => {
  const t = setup([agent("h1", "w1"), agent("k1", "w1", { labels: { "paseo.parent-agent-id": "h1" } })]);
  await flush();
  assert.deepEqual(t.pills("session-role").map((p) => [p.agentId, p.label]), [["h1", "Harness · 1"], ["k1", "Worker"]]);
  t.stop();
});

test("stopping removes every pill", async () => {
  const t = setup([agent("a1", "w1")]);
  await flush();
  assert.equal(t.pills("session-context").length, 1);
  t.stop();
  assert.equal(t.pills("session-context").length, 0);
});
