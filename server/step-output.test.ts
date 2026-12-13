import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stepOutputProblems } from "./step-output";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function put(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text, "utf8");
}

// A throwaway repo on a `story` branch with `server/initiative-loop/supervision.ts` committed as a change from `main`.
function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "step-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  appendFileSync(join(dir, ".git", "info", "exclude"), ".harness/\n");
  put(dir, "README.md", "hello\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "checkout", "-q", "-b", "story");
  put(dir, "server/initiative-loop/supervision.ts", "export {};\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  return dir;
}

const PLAN = (files: string) => `## Plan\n\n**Files:**\n${files}\n\n## Cycles\n\n- [x] Cycle 1 — do it\n`;
const SCOPE = (notes: string) => `\n## Scope changes\n\n${notes}\n`;

// Writes the state to the worktree (the scope check reads it from there) and runs the check as Implement done.
function check(dir: string, state: string) {
  const text = `## Status\nimplement-done\n\n${state}`;
  put(dir, ".harness/state.md", text);
  return stepOutputProblems(dir, "implement", text, { worktree: dir, base: "main", cycle: "1" });
}

test("S2's short-name scope bullets do not name the changed file, so its full path is reported missing", (t) => {
  const dir = repo(t);
  // The planned file is elsewhere; the real bullets from S2 name `supervision.ts`, not the full path.
  const state = PLAN("- `server/other.ts`") + SCOPE("- `supervision.ts`: needed for the board\n- `server/control-room-board.ts` and its test: moved the board");
  const problems = check(dir, state);
  // The first problem is the scope one; the second lists the bullet whose reason could not be read.
  assert.equal(problems.length, 2);
  assert.match(problems[0], /outside the plan: server\/initiative-loop\/supervision\.ts\./);
  assert.match(problems[1], /server\/control-room-board\.ts/);
});

test("a full-path scope bullet with a reason passes", (t) => {
  const dir = repo(t);
  const state = PLAN("- `server/other.ts`") + SCOPE("- `server/initiative-loop/supervision.ts`: needed for the board");
  assert.deepEqual(check(dir, state), []);
});

test("no Files list means no scope problem", (t) => {
  const dir = repo(t);
  assert.deepEqual(check(dir, "## Plan\n\nJust do it.\n\n## Cycles\n\n- [x] Cycle 1 — do it\n"), []);
});

test("a planned file that changed is not a problem", (t) => {
  const dir = repo(t);
  assert.deepEqual(check(dir, PLAN("- `server/initiative-loop/supervision.ts`")), []);
});

test("an unreadable scope note is reported with the missing path", (t) => {
  const dir = repo(t);
  const state = PLAN("- `server/other.ts`") + SCOPE("- `server/initiative-loop/supervision.ts`");
  const problems = check(dir, state);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /outside the plan: server\/initiative-loop\/supervision\.ts\./);
  assert.match(problems[1], /no readable reason: server\/initiative-loop\/supervision\.ts/);
});
