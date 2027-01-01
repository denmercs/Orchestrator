import assert from "node:assert/strict";
import { test } from "node:test";
import { toolTimesFromTranscript } from "./claude-transcript";

const T0 = Date.parse("2026-01-02T10:00:00Z");
const iso = (secs: number) => new Date(T0 + secs * 1000).toISOString();

function use(id: string, name: string, at: number, sidechain = false): string {
  return JSON.stringify({
    type: "assistant", timestamp: iso(at), isSidechain: sidechain,
    message: { content: [{ type: "tool_use", id, name, input: {} }] },
  });
}

function result(id: string, at: number, sidechain = false, isError = false): string {
  return JSON.stringify({
    type: "user", timestamp: iso(at), isSidechain: sidechain,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...(isError ? { is_error: true } : {}) }] },
  });
}

test("a tool_use paired with its tool_result gives the gap in ms, one entry per finished main-thread call", () => {
  // Arrange: a long call, a short call, a running call, a bad line, a sidechain call.
  const lines = [
    use("t1", "Bash", 0), result("t1", 88),
    use("t2", "Read", 100), result("t2", 100.08),
    use("t3", "Edit", 200), // still running: no result
    "{not json",
    use("s1", "Grep", 210, true), result("s1", 250, true),
  ];
  // Act
  const times = toolTimesFromTranscript(lines);
  // Assert
  assert.deepEqual(times, [{ name: "Bash", ms: 88_000, at: T0 }, { name: "Read", ms: 80, at: T0 + 100_000 }]);
});

test("each entry carries its use time, and error: true only when the tool_result has is_error", () => {
  // Arrange: one failed call and one OK call.
  const lines = [use("f", "Bash", 5), result("f", 6, false, true), use("g", "Read", 7), result("g", 8)];
  // Act
  const times = toolTimesFromTranscript(lines);
  // Assert: the OK entry has no error key at all.
  assert.deepEqual(times, [
    { name: "Bash", ms: 1_000, at: T0 + 5_000, error: true },
    { name: "Read", ms: 1_000, at: T0 + 7_000 },
  ]);
});

test("a window keeps only calls whose result lands inside it, ends included", () => {
  // Arrange: three finished calls, results at 10 s, 50 s and 90 s.
  const lines = [
    use("a", "Bash", 0), result("a", 10),
    use("b", "Read", 40), result("b", 50),
    use("c", "Edit", 80), result("c", 90),
  ];
  // Act: the window is exactly [10 s, 50 s].
  const times = toolTimesFromTranscript(lines, { from: T0 + 10_000, to: T0 + 50_000 });
  // Assert
  assert.deepEqual(times, [{ name: "Bash", ms: 10_000, at: T0 }, { name: "Read", ms: 10_000, at: T0 + 40_000 }]);
});

test("no lines give an empty list", () => {
  assert.deepEqual(toolTimesFromTranscript([]), []);
});

// The repo has no property-testing library (no fast-check), so this is a seeded random-input test instead.
test("any shuffle of finished calls, running calls and junk gives one entry per finished main-thread call", () => {
  // Arrange: a small seeded generator, so a failure is reproducible.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  for (let round = 0; round < 50; round++) {
    const lines: string[] = [];
    const expected: { name: string; ms: number }[] = [];
    for (let i = 0; i < 12; i++) {
      const at = Math.floor(rand() * 1000);
      const ms = 1 + Math.floor(rand() * 90_000);
      const kind = Math.floor(rand() * 4);
      if (kind === 0) { lines.push(use(`r${i}`, "Edit", at)); continue; }
      if (kind === 1) { lines.push("{junk", use(`s${i}`, "Grep", at, true), result(`s${i}`, at + ms / 1000, true)); continue; }
      lines.push(use(`c${i}`, `Tool${i}`, at), result(`c${i}`, at + ms / 1000));
      expected.push({ name: `Tool${i}`, ms });
    }
    // Act: the use/result order is kept per call, the calls are interleaved.
    const times = toolTimesFromTranscript(lines);
    // Assert
    assert.deepEqual(times.map((t) => t.ms).sort((x, y) => x - y), expected.map((t) => t.ms).sort((x, y) => x - y));
    assert.deepEqual(times.map((t) => t.name).sort(), expected.map((t) => t.name).sort());
  }
});
