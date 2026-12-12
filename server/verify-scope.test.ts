import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeChanges } from "./plan-files";
import type { VerifyResult } from "../shared/verify";
import { LOCKFILES, SCOPE_FIX_HINT, scopeCheck, scopeReasonForAgent } from "./verify-scope";

const check = (changed: string[], planned: string[], explained: string[] = []) =>
  scopeCheck({ changed, planned, explained: explained.map((path) => ({ path, reason: "needed" })), lockfiles: LOCKFILES });

test("every changed file planned: nothing is out of scope", () => {
  assert.deepEqual(check(["server/a.ts", "./shared/b.ts"], ["server/a.ts", "shared/b.ts"]), { outOfScope: [], explained: [] });
});

test("the test of a planned file is in scope, including x.word.test.ext siblings", () => {
  const planned = ["server/a.ts", "server/verify-run.ts"];
  assert.deepEqual(check(["server/a.test.ts", "server/verify-run.git.test.ts"], planned).outOfScope, []);
  // A test beside an unplanned file, or in another folder, is not covered.
  assert.deepEqual(check(["server/b.test.ts", "shared/a.test.ts"], planned).outOfScope, ["server/b.test.ts", "shared/a.test.ts"]);
});

test("an unplanned file is reported; .harness paths are ignored; paths are case-sensitive", () => {
  const result = check(["server/a.ts", "shared/stuck.ts", ".harness/state.md", "Server/a.ts"], ["server/a.ts"]);
  assert.deepEqual(result.outOfScope, ["shared/stuck.ts", "Server/a.ts"]);
});

test("a file explained under Scope changes is in scope and listed", () => {
  assert.deepEqual(check(["server/a.ts", "docs/x.md"], ["server/a.ts"], ["docs/x.md"]), { outOfScope: [], explained: ["docs/x.md"] });
});

test("a Scope changes bullet with no reason does not excuse the file", () => {
  const explained = scopeChanges("## Scope changes\n- `docs/x.md` —\n- `docs/y.md` — moved\n");
  const result = scopeCheck({ changed: ["docs/x.md", "docs/y.md"], planned: [], explained, lockfiles: LOCKFILES });
  assert.deepEqual(result, { outOfScope: ["docs/x.md"], explained: ["docs/y.md"] });
});

test("a lockfile is in scope only when its package.json is planned", () => {
  assert.deepEqual(check(["package-lock.json", "web/yarn.lock"], ["package.json", "web/package.json"]).outOfScope, []);
  assert.deepEqual(check(["package-lock.json", "web/pnpm-lock.yaml"], ["web/other.ts"]).outOfScope, ["package-lock.json", "web/pnpm-lock.yaml"]);
  assert.deepEqual(check(["web/package-lock.json"], ["package.json"]).outOfScope, ["web/package-lock.json"]);
});

test("the fix hint is added only to a scope failure", () => {
  const failed = scopeReasonForAgent({ reason: "changed files outside its plan: a" });
  assert.equal(failed, `changed files outside its plan: a ${SCOPE_FIX_HINT}`);
  assert.equal(scopeReasonForAgent({ reason: "tests failed" }), "tests failed");
});

test("the fix hint also follows a could-not-be-read note", () => {
  const reason = "a note for c.ts under Scope changes couldn't be read";
  assert.equal(scopeReasonForAgent({ reason }), `${reason} ${SCOPE_FIX_HINT}`);
  const mixed = "changed files outside its plan: a; " + reason;
  assert.equal(scopeReasonForAgent({ reason: mixed }), `${mixed} ${SCOPE_FIX_HINT}`);
});

test("a passing VerifyResult, whose reason is null, gets an empty hand-off reason", () => {
  // Arrange: what the runner records for a run that passed
  const result: VerifyResult = { sha: "s", tree: "t", ok: true, commands: [], reason: null, scope: { outOfScope: [], explained: [] } };
  // Act + Assert: the real result type is accepted and nothing is added
  assert.equal(scopeReasonForAgent(result), "");
});
