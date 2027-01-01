import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toolTimesFromGemini } from "./gemini-transcript";

const T0 = Date.parse("2026-01-02T10:00:00Z");
const lines = readFileSync(new URL("./fixtures/gemini-session.jsonl", import.meta.url), "utf8").split("\n");

test("finished Gemini tool calls give start, duration and error flag; a running call and a bad line are left out", () => {
  // Arrange + Act: the whole session window, plus a line that is not JSON.
  const got = toolTimesFromGemini(["{not json", ...lines], { from: T0, to: T0 + 3600_000 });
  // Assert
  assert.deepEqual(got, [
    { name: "run_shell_command", ms: 88_000, at: T0 + 2000 },
    { name: "read_file", ms: 80, at: T0 + 91_000, error: true },
    { name: "grep", ms: 2000, at: T0 + 300_000 },
  ]);
});

test("only calls that finished inside the window are kept", () => {
  // The window covers the second call only.
  const got = toolTimesFromGemini(lines, { from: T0 + 90_500, to: T0 + 92_000 });
  assert.deepEqual(got.map((t) => t.name), ["read_file"]);
});

test("a session with no call timing gives an empty list", () => {
  const bare = [JSON.stringify({ type: "gemini", toolCalls: [{ name: "grep", status: "success" }] })];
  assert.deepEqual(toolTimesFromGemini(bare, { from: 0, to: Date.now() + 1e12 }), []);
});
