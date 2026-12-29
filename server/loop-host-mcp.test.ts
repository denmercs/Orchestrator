import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { mcpLoopHost } from "./loop-host-mcp";

const setup = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "loop-host-mcp-")));
  const options = { sessionsFile: path.join(root, "sessions.json"), worktreesDir: path.join(root, "worktrees") };
  return { options, mcp: mcpLoopHost(options) };
};

const input = (prompt: string) => ({
  title: "S1 plan",
  config: FALLBACK_AGENT_CONFIG,
  prompt,
  labels: { "loop-step": "plan", story: "S1" },
});

test("startStepAgent queues the prompt; take hands it out once and the session runs", async () => {
  // Arrange
  const { mcp } = setup();
  const { id } = await mcp.host.startStepAgent("/work/s1", input("Plan S1"));
  assert.equal((await mcp.host.refreshSession(id))?.activeTurn, null);

  // Act
  const first = mcp.take();
  const second = mcp.take();

  // Assert: handed out once, with where and what; the session now has a turn running
  assert.deepEqual(first, { sessionId: id, cwd: "/work/s1", labels: input("").labels, prompt: "Plan S1" });
  assert.equal(second, null);
  assert.equal((await mcp.host.refreshSession(id))?.status, "running");
  assert.ok((await mcp.host.refreshSession(id))?.activeTurn);
});

test("sendToStep queues a follow-up that the next take hands out", async () => {
  // Arrange
  const { mcp } = setup();
  const { id } = await mcp.host.startStepAgent("/work/s1", input("Plan S1"));
  mcp.take();

  // Act
  await mcp.host.sendToStep(id, "Approved, carry on");

  // Assert
  assert.equal(mcp.take()?.prompt, "Approved, carry on");
  assert.equal(mcp.take(), null);
});

test("complete ends the turn as completed and the session goes idle", async () => {
  // Arrange
  const { mcp } = setup();
  const { id } = await mcp.host.startStepAgent("/work/s1", input("Plan S1"));
  mcp.take();

  // Act
  const ended = mcp.complete(id);

  // Assert
  assert.deepEqual(ended, { agentId: id, outcome: { kind: "completed" } });
  assert.equal((await mcp.host.refreshSession(id))?.status, "idle");
  assert.equal((await mcp.host.refreshSession(id))?.activeTurn, null);
});

test("records survive a new instance over the same file, a handed-out prompt included", async () => {
  // Arrange
  const { options, mcp } = setup();
  const { id } = await mcp.host.startStepAgent("/work/s1", input("Plan S1"));
  const { id: other } = await mcp.host.startStepAgent("/work/s2", input("Plan S2"));
  mcp.take();

  // Act
  const again = mcpLoopHost(options);

  // Assert: S1 is still running with its prompt known; S2 is still waiting to be taken
  assert.deepEqual(again.handedOut(id), { sessionId: id, cwd: "/work/s1", labels: input("").labels, prompt: "Plan S1" });
  assert.equal(again.take()?.sessionId, other);
  assert.equal((await again.host.listStepAgents()).length, 2);
});
