import assert from "node:assert/strict";
import { test } from "node:test";
import { openControlRoom } from "./control-room-model";

const URL = "http://127.0.0.1:4321/?t=abc";

function fakes() {
  const calls: string[] = [];
  return {
    calls,
    openBrowser: (input: { url: string; workspaceId: string }) => void calls.push(`browser ${input.workspaceId} ${input.url}`),
    openExternal: async (url: string) => void calls.push(`external ${url}`),
  };
}

test("opens in Paseo's browser inside the harness repo's workspace when both are available", async () => {
  const f = fakes();
  await openControlRoom({ url: URL, workspaceId: "ws-1", openBrowser: f.openBrowser, openExternal: f.openExternal });
  assert.deepEqual(f.calls, [`browser ws-1 ${URL}`]);
});

test("falls back to the system browser without openBrowser (not the desktop app)", async () => {
  const f = fakes();
  await openControlRoom({ url: URL, workspaceId: "ws-1", openBrowser: undefined, openExternal: f.openExternal });
  assert.deepEqual(f.calls, [`external ${URL}`]);
});

test("falls back to the system browser without a harness workspace", async () => {
  const f = fakes();
  await openControlRoom({ url: URL, workspaceId: null, openBrowser: f.openBrowser, openExternal: f.openExternal });
  assert.deepEqual(f.calls, [`external ${URL}`]);
});
