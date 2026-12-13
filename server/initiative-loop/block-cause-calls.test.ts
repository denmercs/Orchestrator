import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { BLOCK_CAUSES } from "../../shared/block-cause";
import { readStoryFiles } from "../harness-layout";
import { block } from "./common";

const here = dirname(fileURLToPath(import.meta.url));

test("block() writes the cause beside the kind and leaves the kind alone", () => {
  // Arrange: a story file four levels under an initiative dir, as the loop lays them out.
  const root = mkdtempSync(join(tmpdir(), "block-cause-"));
  const stories = join(root, "init", "phases", "1-p", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "01-a.md"), "---\nid: S1\ntitle: A\nstatus: in-progress\n---\n\nBody\n");
  const story = readStoryFiles(dirname(stories))[0];
  // Act
  block(story, "same tests again", "same-test-failing", "stuck", false);
  // Assert
  const meta = readStoryFiles(dirname(stories))[0].meta;
  assert.equal(meta.status, "blocked");
  assert.equal(meta.block_cause, "same-test-failing");
  assert.equal(meta.block_kind, "stuck");
});

const files = (): string[] => [
  ...readdirSync(here).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => join(here, name)),
  join(here, "..", "verify-gate.ts"),
  join(here, "..", "recovery.ts"),
];

// Every `block(` call's argument count and, where the cause is a string literal, that literal.
function blockCalls(file: string, text = readFileSync(file, "utf8")) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const calls: { file: string; line: number; args: number; literal: string | null }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "block") {
      const third = node.arguments[2];
      calls.push({
        file,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        args: node.arguments.length,
        literal: third && ts.isStringLiteralLike(third) ? third.text : null,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const problems = (calls: ReturnType<typeof blockCalls>) =>
  calls.filter((call) => call.args < 3 || (call.literal !== null && !(BLOCK_CAUSES as readonly string[]).includes(call.literal)));

test("every block( call in the initiative loop and the verify gate names a known cause", () => {
  const calls = files().flatMap((file) => blockCalls(file));
  assert.ok(calls.length >= 20, `expected to find the block( calls, found ${calls.length}`);
  assert.deepEqual(problems(calls), []);
});

test("the scan flags a call with no cause and one with an unknown cause", () => {
  const calls = blockCalls("x.ts", 'block(story, "why", "step");\nblock(story, "why", "nope", "step");\nblock(story, "why", "ci", "pr");');
  assert.deepEqual(problems(calls).map((call) => call.line), [1, 2]);
});
