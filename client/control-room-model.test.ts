import assert from "node:assert/strict";
import { test } from "node:test";
import { onceOpener, openControlRoom, urlWhenReady } from "./control-room-model";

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

test("the screen opens the page once, when the URL first arrives, and not again on later polls", () => {
  const opened: string[] = [];
  const opener = onceOpener((url) => void opened.push(url));

  opener(null);
  opener(URL);
  opener(URL);
  opener("http://127.0.0.1:1/other");

  assert.deepEqual(opened, [URL]);
});

test("nothing opens until both the URL and the settings are ready", () => {
  const opened: string[] = [];
  const opener = onceOpener((url) => void opened.push(url));

  // Arrange: the badge answers while settings are still loading.
  opener(urlWhenReady(URL, true));
  assert.deepEqual(opened, []);

  // Act: settings finish; the once-guard was not spent on the early call.
  opener(urlWhenReady(URL, false));
  opener(urlWhenReady(URL, false));

  assert.deepEqual(opened, [URL]);
  assert.equal(urlWhenReady(null, false), null);
});
