import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planFiles, planFilesIn, scopeChanges, scopeInputOf } from "./plan-files";

const state = (body: string) => `# Story\n\n## Status\nx\n\n## Plan\nText.\n\n${body}\n\n## Open decisions\n- none\n`;

function worktreeWith(text: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "plan-files-"));
  if (text !== null) {
    mkdirSync(join(dir, ".harness"), { recursive: true });
    writeFileSync(join(dir, ".harness", "state.md"), text, "utf8");
  }
  return dir;
}

test("planFilesIn reads the first backticked path of each Files bullet and normalises it", () => {
  const text = state("**Files:**\n- `server/a.ts` — new\n- `./shared\\b.ts` — edit\n\n**Calls:**\n- `server/not-a-file.ts`");
  assert.deepEqual(planFilesIn(text), ["server/a.ts", "shared/b.ts"]);
});

test("planFilesIn gives no paths when there is no Files list", () => {
  assert.deepEqual(planFilesIn(state("**Calls:**\n- `server/a.ts`")), []);
});

test("scopeChanges keeps bullets with a reason after a dash, hyphen or colon", () => {
  const text = state("") + "\n## Scope changes\n- `./a.ts` — needed by b\n- `b.ts` - because\n- `c.ts`: why\n";
  assert.deepEqual(scopeChanges(text), [
    { path: "a.ts", reason: "needed by b" },
    { path: "b.ts", reason: "because" },
    { path: "c.ts", reason: "why" },
  ]);
});

test("scopeChanges drops a bullet with no reason, and ignores bullets in other sections", () => {
  const text = state("- `other.ts` — not here") + "\n## Scope changes\n- `a.ts` —   \n- `b.ts`\n- `c.ts` — real\n\n## Next\n- `d.ts` — late\n";
  assert.deepEqual(scopeChanges(text), [{ path: "c.ts", reason: "real" }]);
});

test("scopeInputOf has files null when there is no Files list, and still returns explained paths", () => {
  const dir = worktreeWith(state("**Calls:**\n- `x.ts`") + "\n## Scope changes\n- `a.ts` — why\n");
  assert.deepEqual(scopeInputOf(dir), { files: null, explained: [{ path: "a.ts", reason: "why" }] });
});

test("scopeInputOf has files null and nothing explained when there is no state.md", () => {
  assert.deepEqual(scopeInputOf(worktreeWith(null)), { files: null, explained: [] });
});

test("scopeInputOf returns the planned files and the explained list; planFiles agrees", () => {
  const dir = worktreeWith(state("**Files:**\n- `a.ts` — new") + "\n## Scope changes\n- `b.ts` — why\n");
  assert.deepEqual(scopeInputOf(dir), { files: ["a.ts"], explained: [{ path: "b.ts", reason: "why" }] });
  assert.deepEqual(planFiles(dir), ["a.ts"]);
});
