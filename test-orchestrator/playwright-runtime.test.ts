import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { watchPage } from "./playwright-runtime.mjs";
import { blockOutsideHosts } from "./playwright-block.mjs";

const consoleMessage = (type: string, text: string, url = "") => ({ type: () => type, text: () => text, location: () => ({ url }) });
const request = (method: string, url: string, failure: string | null = null) => ({ method: () => method, url: () => url, failure: () => (failure ? { errorText: failure } : null) });
const response = (status: number, method: string, url: string) => ({ status: () => status, url: () => url, request: () => request(method, url) });

test("records console errors, page errors, 4xx/5xx responses and failed requests; skips URLs the block aborted and their Failed to load resource message", () => {
  // Arrange: a fake page, and a URL the host block aborted.
  const page = new EventEmitter();
  const blocked = new Set(["https://example.com/track.js"]);
  const entries = watchPage(page, blocked);

  // Act: a mix of real problems and noise.
  page.emit("console", consoleMessage("log", "hello"));
  page.emit("console", consoleMessage("warning", "careful"));
  page.emit("console", consoleMessage("error", "boom"));
  page.emit("console", consoleMessage("error", "Failed to load resource: net::ERR_FAILED", "https://example.com/track.js"));
  page.emit("pageerror", new Error("uncaught"));
  page.emit("response", response(200, "GET", "http://localhost/ok"));
  page.emit("response", response(302, "GET", "http://localhost/moved"));
  page.emit("response", response(404, "GET", "http://localhost/missing"));
  page.emit("response", response(500, "POST", "http://localhost/api"));
  page.emit("requestfailed", request("GET", "http://localhost/dropped", "net::ERR_CONNECTION_RESET"));
  page.emit("requestfailed", request("GET", "https://example.com/track.js", "net::ERR_FAILED"));

  // Assert: only the real problems, in order, with the right kind.
  assert.deepEqual(entries, [
    { kind: "CONSOLE", text: "boom" },
    { kind: "CONSOLE", text: "uncaught" },
    { kind: "NETWORK", text: "GET http://localhost/missing 404" },
    { kind: "NETWORK", text: "POST http://localhost/api 500" },
    { kind: "NETWORK", text: "GET http://localhost/dropped net::ERR_CONNECTION_RESET" },
  ]);
});

test("one failed request is one NETWORK entry, not also a CONSOLE entry from Chromium's Failed to load resource message", () => {
  // Arrange
  const page = new EventEmitter();
  const entries = watchPage(page, new Set());

  // Act: Chromium emits both the response and a console error (text without the URL, which lives in location()) for one 404.
  page.emit("response", response(404, "GET", "http://localhost/missing"));
  page.emit("console", consoleMessage("error", "Failed to load resource: the server responded with a status of 404 (Not Found)", "http://localhost/missing"));

  // Assert
  assert.deepEqual(entries, [{ kind: "NETWORK", text: "GET http://localhost/missing 404" }]);
});

test("blockOutsideHosts returns the URLs it aborted, and not the ones it allowed", async () => {
  // Arrange
  let handler: ((route: { request: () => { url: () => string }; abort: () => string; fallback: () => string }) => string) | undefined;
  const context = { route: async (_glob: string, fn: typeof handler) => {
    handler = fn;
  } };
  const route = (url: string) => ({ request: () => ({ url: () => url }), abort: () => "aborted", fallback: () => "allowed" });

  // Act
  const blocked = await blockOutsideHosts(context, new Set(["localhost"]));
  handler?.(route("http://localhost:4173/"));
  handler?.(route("https://example.com/a.js"));

  // Assert
  assert.deepEqual([...blocked], ["https://example.com/a.js"]);
});
