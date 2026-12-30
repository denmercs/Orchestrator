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

function result(id: string, at: number, sidechain = false): string {
  return JSON.stringify({
    type: "user", timestamp: iso(at), isSidechain: sidechain,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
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
  assert.deepEqual(times, [{ name: "Bash", ms: 88_000 }, { name: "Read", ms: 80 }]);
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
  assert.deepEqual(times, [{ name: "Bash", ms: 10_000 }, { name: "Read", ms: 10_000 }]);
});

test("no lines give an empty list", () => {
  assert.deepEqual(toolTimesFromTranscript([]), []);
});
