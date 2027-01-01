import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readGeminiToolMs } from "./gemini-transcript";

const T0 = Date.parse("2026-01-02T10:00:00Z");
const fixture = new URL("../shared/fixtures/gemini-session.jsonl", import.meta.url);
const query = { cwd: "/repo", from: T0, to: T0 + 3600_000 };
const homes: string[] = [];

/** A temp home with one Gemini project folder for `root`, holding the given session files (name -> source path or text). */
function home(root: string, sessions: Record<string, URL | string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gemini-home-"));
  homes.push(dir);
  const project = join(dir, ".gemini", "tmp", "proj");
  mkdirSync(join(project, "chats"), { recursive: true });
  writeFileSync(join(project, ".project_root"), `${root}\n`);
  for (const [name, src] of Object.entries(sessions)) {
    const file = join(project, "chats", name);
    if (typeof src === "string") writeFileSync(file, src);
    else copyFileSync(src, file);
  }
  return dir;
}

after(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

test("finds the session by project root and session id", () => {
  // Arrange: the named session and a newer decoy with other timing.
  const decoy = `${JSON.stringify({ sessionId: "other" })}\n${JSON.stringify({ toolCalls: [{ name: "decoy", startTime: T0 + 1000, endTime: T0 + 2000 }] })}`;
  const h = home("/repo", { "session-a.jsonl": fixture, "session-b.jsonl": decoy });
  utimesSync(join(h, ".gemini/tmp/proj/chats/session-b.jsonl"), new Date(), new Date(Date.now() + 5000));
  // Act
  const got = readGeminiToolMs({ ...query, sessionId: "sess-1" }, h);
  // Assert
  assert.deepEqual(got?.map((t) => t.name), ["run_shell_command", "read_file", "grep"]);
});

test("without a matching session id, the newest file with calls in the window is used", () => {
  // Arrange: one session file, asked for under an id it does not carry.
  const h = home("/repo", { "session-a.jsonl": fixture });
  // Act + Assert: the fallback still finds its 3 calls.
  assert.equal(readGeminiToolMs({ ...query, sessionId: "nope" }, h)?.length, 3);
});

test("undefined when no project matches, the window is empty, or the file records no timing", () => {
  // Arrange + Act + Assert, case by case.
  // No project folder whose .project_root is the cwd:
  assert.equal(readGeminiToolMs(query, home("/elsewhere", { "session-a.jsonl": fixture })), undefined);
  // A window before every call:
  assert.equal(readGeminiToolMs({ ...query, from: 0, to: 1 }, home("/repo", { "session-a.jsonl": fixture })), undefined);
  // A call with no start or end time:
  const bare = JSON.stringify({ toolCalls: [{ name: "grep", status: "success" }] });
  assert.equal(readGeminiToolMs(query, home("/repo", { "session-a.jsonl": bare })), undefined);
  // A home folder that does not exist:
  assert.equal(readGeminiToolMs(query, join(tmpdir(), "no-such-home-dir")), undefined);
});
