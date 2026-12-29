import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planFiles, planFilesIn, scopeChanges, scopeInputOf, unreadableScopeNotes } from "./plan-files";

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
  const text = `${state("")}\n## Scope changes\n- \`./a.ts\` — needed by b\n- \`b.ts\` - because\n- \`c.ts\`: why\n`;
  assert.deepEqual(scopeChanges(text), [
    { path: "a.ts", reason: "needed by b" },
    { path: "b.ts", reason: "because" },
    { path: "c.ts", reason: "why" },
  ]);
});

test("scopeChanges reads a bullet with a short note in parentheses after the path", () => {
  // Plans often write "(new)" or "(moved)" after the path; the reason must still be read.
  const text = `${state("")}\n## Scope changes\n- \`a.ts\` (new): reason\n- \`b.ts\` (moved) — reason\n`;
  assert.deepEqual(scopeChanges(text), [
    { path: "a.ts", reason: "reason" },
    { path: "b.ts", reason: "reason" },
  ]);
});

test("scopeChanges drops a bullet with no reason, and ignores bullets in other sections", () => {
  const text = `${state("- `other.ts` — not here")}\n## Scope changes\n- \`a.ts\` —   \n- \`b.ts\`\n- \`c.ts\` — real\n\n## Next\n- \`d.ts\` — late\n`;
  assert.deepEqual(scopeChanges(text), [{ path: "c.ts", reason: "real" }]);
});

test("scopeInputOf has files null when there is no Files list, and still returns explained paths", () => {
  const dir = worktreeWith(`${state("**Calls:**\n- `x.ts`")}\n## Scope changes\n- \`a.ts\` — why\n`);
  assert.deepEqual(scopeInputOf(dir), { files: null, explained: [{ path: "a.ts", reason: "why" }], unreadable: [] });
});

test("scopeInputOf has files null and nothing explained when there is no state.md", () => {
  assert.deepEqual(scopeInputOf(worktreeWith(null)), { files: null, explained: [], unreadable: [] });
});

test("scopeInputOf returns the planned files and the explained list; planFiles agrees", () => {
  const dir = worktreeWith(`${state("**Files:**\n- `a.ts` — new")}\n## Scope changes\n- \`b.ts\` — why\n`);
  assert.deepEqual(scopeInputOf(dir), { files: ["a.ts"], explained: [{ path: "b.ts", reason: "why" }], unreadable: [] });
  assert.deepEqual(planFiles(dir), ["a.ts"]);
});

test("unreadableScopeNotes lists bullets that do not parse or have no reason, not the readable ones", () => {
  // A note the gate can't read must be reported, or the story is told it is unexplained with no hint why.
  const text =
    state("") +
    "\n## Scope changes\n- `a.ts` — fine\n- `c.ts` because reasons\n- `./d.ts` —   \n- `e.ts`\n\n## Next\n- `f.ts` late\n";
  assert.deepEqual(unreadableScopeNotes(text), ["c.ts", "d.ts", "e.ts"]);
  assert.deepEqual(scopeInputOf(worktreeWith(text)).unreadable, ["c.ts", "d.ts", "e.ts"]);
  assert.deepEqual(scopeChanges(text), [{ path: "a.ts", reason: "fine" }]);
});

const scoped = (bullets: string) => `${state("")}\n## Scope changes\n${bullets}\n`;

test("scopeChanges reads bare paths, one per bullet, with a colon or a parenthetical note (T15, T7)", () => {
  // Fix agents wrote these without backticks; Verify blocked on them until a manager rewrote the bullet.
  const text = scoped(
    [
      "- docs/context/loop.md: documents the one-Verify-per-repo slot.",
      "- server/verify-status.test.ts: its fake job list needed the repo key.",
      "- test-support/passing-verify-driver.ts (new): a driver that always passes, for the Verify node tests.",
    ].join("\n"),
  );
  assert.deepEqual(scopeChanges(text), [
    { path: "docs/context/loop.md", reason: "documents the one-Verify-per-repo slot." },
    { path: "server/verify-status.test.ts", reason: "its fake job list needed the repo key." },
    { path: "test-support/passing-verify-driver.ts", reason: "a driver that always passes, for the Verify node tests." },
  ]);
  assert.deepEqual(unreadableScopeNotes(text), []);
});

test("scopeChanges gives every comma-listed path the bullet's reason, and keeps backticked words in a reason out of the paths (T9)", () => {
  const board = "the `second-review-stale` card and its ORDER entry live in the board builder (Plan names it as `kindOf` and the card builder).";
  const text = scoped(
    [
      `- server/control-room-board.ts, server/control-room-board.test.ts: ${board}`,
      "- server/story-steps.ts: `launchStep` takes `extra.recheck` (Plan lists it).",
      "- server/initiative-loop/split.test.ts: its loop method list had to include `recheckSecondReview`.",
    ].join("\n"),
  );
  assert.deepEqual(scopeChanges(text), [
    { path: "server/control-room-board.ts", reason: board },
    { path: "server/control-room-board.test.ts", reason: board },
    { path: "server/story-steps.ts", reason: "`launchStep` takes `extra.recheck` (Plan lists it)." },
    { path: "server/initiative-loop/split.test.ts", reason: "its loop method list had to include `recheckSecondReview`." },
  ]);
  assert.deepEqual(unreadableScopeNotes(text), []);
});

test("a bare path with no reason explains nothing and is reported as unreadable", () => {
  const text = scoped("- server/x.ts\n- server/y.ts:\n- server/z.ts — fine\n- server/w.ts because reasons");
  assert.deepEqual(scopeChanges(text), [{ path: "server/z.ts", reason: "fine" }]);
  assert.deepEqual(unreadableScopeNotes(text), ["server/x.ts", "server/y.ts", "server/w.ts"]);
});

test("a path named only inside another bullet's reason is not explained", () => {
  const text = scoped("- a/b.ts: moved the helper out of c/d.ts");
  assert.deepEqual(scopeChanges(text), [{ path: "a/b.ts", reason: "moved the helper out of c/d.ts" }]);
});

test("scopeChanges normalises a leading ./ and keeps x/a.ts a different path from a.ts", () => {
  const paths = scopeChanges(scoped("- ./a.ts: one\n- x/a.ts: two")).map((note) => note.path);
  assert.deepEqual(paths, ["a.ts", "x/a.ts"]);
});

test("a backticked path takes a hyphen with no spaces as its separator", () => {
  const text = scoped("- `a.ts` -reason one\n- `b.ts`- reason two");
  assert.deepEqual(scopeChanges(text), [{ path: "a.ts", reason: "reason one" }, { path: "b.ts", reason: "reason two" }]);
  assert.deepEqual(unreadableScopeNotes(text), []);
});

test("punctuation stuck to a bare path is not part of the path", () => {
  const text = scoped("- server/x.ts— why\n- server/y.ts; because\n- server/z.ts.");
  assert.deepEqual(scopeChanges(text), [{ path: "server/x.ts", reason: "why" }]);
  assert.deepEqual(unreadableScopeNotes(text), ["server/y.ts", "server/z.ts"]);
});

test("a hyphen inside a bare path is not a separator", () => {
  assert.deepEqual(scopeChanges(scoped("- server/verify-gate.ts - why")), [{ path: "server/verify-gate.ts", reason: "why" }]);
});
