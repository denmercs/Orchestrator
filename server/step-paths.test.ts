import assert from "node:assert/strict";
import { test } from "node:test";
import { planTerms, stepPaths } from "./step-paths";

const plan = "**Files:** `server/b.ts` (new), `server/a.ts`\n**Commands:** `npm test`";
const diff = ["server/a.ts", "shared/data.ts"];

test("stepPaths: implement, review and other steps", () => {
  const rows: [string, string, Parameters<typeof stepPaths>[1], string[]][] = [
    ["implement with no cycle takes the plan only", "implement", { plan, diff }, ["server/b.ts", "server/a.ts"]],
    ["implement cycle 1 takes the plan only", "implement", { plan, diff, cycle: 1 }, ["server/b.ts", "server/a.ts"]],
    [
      "implement cycle 2 is diff then plan, no repeats",
      "implement",
      { plan, diff, cycle: 2 },
      ["server/a.ts", "shared/data.ts", "server/b.ts"],
    ],
    ["review takes the diff", "review", { plan, diff }, diff],
    ["plan gives nothing", "plan", { plan, diff }, []],
    ["diagnose gives nothing", "diagnose", { plan, diff }, []],
  ];
  for (const [name, step, input, want] of rows) assert.deepEqual(stepPaths(step, input), want, name);
});

test("stepPaths: fix narrows the diff to the files the failing text names", () => {
  const rows: [string, string[], string | undefined, string[]][] = [
    ["file:line", diff, "FAIL server/a.ts:12 expected 1", ["server/a.ts"]],
    ["absolute runner path", diff, "at /home/runner/work/x/x/server/a.ts:3:1", ["server/a.ts"]],
    ["a non-diff file only", diff, "FAIL server/other.ts:1", diff],
    ["empty", diff, "", diff],
    ["missing", diff, undefined, diff],
    ["a.ts does not match data.ts", ["a.ts", "shared/data.ts"], "error in shared/data.ts", ["shared/data.ts"]],
  ];
  for (const [name, files, failing, want] of rows) {
    assert.deepEqual(stepPaths("fix", { plan, diff: files, failing }), want, name);
  }
});

test("planTerms: slug, folder and stem hits with a word boundary", () => {
  const memory = { slug: "memory", globs: ["shared/memory.ts"] };
  const loop = { slug: "loop", globs: ["server/**"] };
  const planArea = { slug: "plan", globs: ["server/plan-paths.ts"] };
  const notes = { slug: "n", globs: ["shared/notes/*.md"] };
  const stemOnly = { slug: "x", globs: ["server/plan-paths.ts"] };
  const rows: [string, string, Parameters<typeof planTerms>[1], string[]][] = [
    ["slug hit", "touch the loop", [loop], ["loop"]],
    ["folder hit from server/**", "change the server code", [loop], ["loop"]],
    ["folder hit from a nested glob", "shared notes here", [notes], ["n"]],
    ["stem hit from shared/memory.ts", "edit memory", [{ slug: "m", globs: memory.globs }], ["m"]],
    ["plan-paths stem is not hit by a bare plan", "write a plan", [stemOnly], []],
    ["plan does not match plan-paths", "uses plan-paths today", [{ slug: "plan", globs: ["docs/**"] }], []],
    ["plan-paths matches its own stem", "uses plan-paths today", [stemOnly], ["x"]],
    ["plan matches the bare word", "write a plan", [planArea], ["plan"]],
    ["case-insensitive", "The SERVER", [loop], ["loop"]],
    ["names nothing", "unrelated words", [memory, loop, planArea, notes], []],
    ["given order is kept", "server and memory", [memory, loop], ["memory", "loop"]],
  ];
  for (const [name, text, areas, want] of rows) assert.deepEqual(planTerms(text, areas), want, name);
});
