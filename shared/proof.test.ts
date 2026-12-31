import assert from "node:assert/strict";
import { test } from "node:test";
import { proofOf } from "./proof";

const state = (proof: string) => `# S1\n\n## Plan\nDo it.\n\n## Proof\n${proof}\n\n## Cycles\n- [ ] one\n`;

test("reads the Run command and the Expect text", () => {
  const text = state("**Run:** `node bin/orchestrator.mjs loop --help`\n**Expect:** Usage: orchestrator loop");
  assert.deepEqual(proofOf(text), { kind: "run", cmd: "node bin/orchestrator.mjs loop --help", expect: "Usage: orchestrator loop" });
});

test("reads an exemption for ui or docs", () => {
  assert.deepEqual(proofOf(state("**Exempt:** ui")), { kind: "exempt", why: "ui" });
  assert.deepEqual(proofOf(state("**Exempt:** docs")), { kind: "exempt", why: "docs" });
});

test("a missing section, an empty Run or a missing Expect is missing", () => {
  assert.deepEqual(proofOf("# S1\n\n## Plan\nDo it.\n"), { kind: "missing" });
  assert.deepEqual(proofOf(state("**Run:** ``\n**Expect:** hi")), { kind: "missing" });
  assert.deepEqual(proofOf(state("**Run:** `echo hi`")), { kind: "missing" });
  assert.deepEqual(proofOf(state("**Run:** `echo hi`\n**Expect:**")), { kind: "missing" });
});

test("a Run line in another section does not count", () => {
  const text = "# S1\n\n## Plan\n**Run:** `echo hi`\n**Expect:** hi\n\n## Proof\n\n## Cycles\n";
  assert.deepEqual(proofOf(text), { kind: "missing" });
});
