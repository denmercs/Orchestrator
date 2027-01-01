import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readToolMs } from "./claude-transcript";

const T0 = Date.parse("2026-01-02T10:00:00Z");
const iso = (secs: number) => new Date(T0 + secs * 1000).toISOString();
const CWD = "/Users/dev/.paseo/worktrees/ab12_cd/story-1";
const SLUG = "-Users-dev--paseo-worktrees-ab12-cd-story-1";
const window = { from: T0, to: T0 + 600_000 };

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "claude-transcript-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// One finished call, `secs` long, starting `at` seconds after T0.
function call(id: string, name: string, at: number, secs: number): string {
  const use = { type: "assistant", timestamp: iso(at), message: { content: [{ type: "tool_use", id, name }] } };
  const res = { type: "user", timestamp: iso(at + secs), message: { content: [{ type: "tool_result", tool_use_id: id }] } };
  return `${JSON.stringify(use)}\n${JSON.stringify(res)}\n`;
}

// Writes <home>/.claude/projects/<SLUG>/<file> with an mtime `age` seconds ago-ish (higher = older).
function transcript(file: string, body: string, age = 0): void {
  const folder = join(home, ".claude", "projects", SLUG);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), body);
  const when = new Date(T0 + (1000 - age) * 1000);
  utimesSync(join(folder, file), when, when);
}

test("a session id reads that file, even when a newer file exists", async () => {
  // Arrange: the named session ran Bash 5 s; a newer session ran Read 1 s.
  transcript("sess-a.jsonl", call("t1", "Bash", 10, 5), 10);
  transcript("sess-b.jsonl", call("t2", "Read", 20, 1), 0);
  // Act
  const ms = readToolMs({ cwd: CWD, sessionId: "sess-a", ...window }, home);
  // Assert
  assert.deepEqual(ms, [{ name: "Bash", ms: 5000, at: T0 + 10_000 }]);
});

test("without a session id the newest file with calls in the window is used", () => {
  // Arrange: newest file only has calls outside the window; the older one has a call inside it.
  transcript("old.jsonl", call("t1", "Edit", 30, 2), 20);
  transcript("newest.jsonl", call("t2", "Bash", 5000, 2), 0);
  // Act
  const ms = readToolMs({ cwd: CWD, ...window }, home);
  // Assert
  assert.deepEqual(ms, [{ name: "Edit", ms: 2000, at: T0 + 30_000 }]);
});

test("a session id whose file is absent falls back to the newest file with calls in the window", () => {
  // Arrange: Paseo's id matches no file name; the folder has one file with a call in the window.
  transcript("real-name.jsonl", call("t1", "Bash", 10, 5));
  // Act
  const ms = readToolMs({ cwd: CWD, sessionId: "paseo-id", ...window }, home);
  // Assert
  assert.deepEqual(ms, [{ name: "Bash", ms: 5000, at: T0 + 10_000 }]);
});

test("a missing folder, a missing session file or no calls in the window give undefined", () => {
  // Act and assert: no folder at all
  assert.equal(readToolMs({ cwd: CWD, ...window }, home), undefined);
  // Arrange: folder with a file that has no paired call in the window
  transcript("only.jsonl", call("t1", "Bash", 5000, 2));
  // Act and assert
  assert.equal(readToolMs({ cwd: CWD, ...window }, home), undefined);
  assert.equal(readToolMs({ cwd: CWD, sessionId: "nope", ...window }, home), undefined);
});
