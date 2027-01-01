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
  // Arrange + Act: the window covers the second call only.
  const got = toolTimesFromGemini(lines, { from: T0 + 90_500, to: T0 + 92_000 });
  // Assert
  assert.deepEqual(got.map((t) => t.name), ["read_file"]);
});

test("a session with no call timing gives an empty list", () => {
  // Arrange + Act + Assert: a call with a status but no start or end time.
  const bare = [JSON.stringify({ type: "gemini", toolCalls: [{ name: "grep", status: "success" }] })];
  assert.deepEqual(toolTimesFromGemini(bare, { from: 0, to: Date.now() + 1e12 }), []);
});

// The repo has no property-testing library (no fast-check), so this is a seeded random-input test instead.
test("any mix of finished calls, running calls and junk gives one entry per finished call inside the window", () => {
  // Arrange: a small seeded generator, so a failure is reproducible.
  let seed = 7;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const window = { from: 1000, to: 5000 };
  for (let round = 0; round < 50; round++) {
    const rows: string[] = [];
    const expected: { name: string; ms: number }[] = [];
    for (let i = 0; i < 12; i++) {
      const start = Math.floor(rand() * 6000);
      const ms = Math.floor(rand() * 3000);
      const kind = Math.floor(rand() * 3);
      if (kind === 0) rows.push("{junk", JSON.stringify({ toolCalls: [{ name: `run${i}`, startTime: start }] }));
      else {
        rows.push(JSON.stringify({ toolCalls: [{ name: `T${i}`, startTime: start, endTime: start + ms }] }));
        if (start + ms >= window.from && start + ms <= window.to) expected.push({ name: `T${i}`, ms });
      }
    }
    // Act: junk lines must not throw.
    const got = toolTimesFromGemini(rows, window);
    // Assert: each returned ms is its end minus its start, and only in-window ends are kept.
    assert.deepEqual(got.map((t) => [t.name, t.ms]), expected.map((t) => [t.name, t.ms]));
  }
});
