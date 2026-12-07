import assert from "node:assert/strict";
import { test } from "node:test";
import { pickLines, spawnPlan } from "./brief";

// Real `node --test` output when piped (TAP): one passing test, a failing child, and its
// `subtestsFailed` parent.
const TAP_FAILING = `TAP version 13
# Subtest: adds
ok 1 - adds
  ---
  duration_ms: 0.298916
  type: 'test'
  ...
# Subtest: parent
    # Subtest: child breaks
    not ok 1 - child breaks
      ---
      duration_ms: 0.2955
      type: 'test'
      location: '/tmp/t.test.mjs:5:11'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:

        2 !== 3

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: 3
      actual: 2
      operator: 'strictEqual'
      stack: |-
        TestContext.<anonymous> (file:///tmp/t.test.mjs:5:45)
        Test.runInAsyncScope (node:async_hooks:214:14)
      ...
    1..1
not ok 2 - parent
  ---
  duration_ms: 0.42825
  type: 'test'
  location: '/tmp/t.test.mjs:4:1'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  code: 'ERR_TEST_FAILURE'
  ...
1..2
# tests 3
# suites 0
# pass 1
# fail 2
# cancelled 0
# skipped 0
# todo 0
# duration_ms 44.717792
`;

const TAP_PASSING = `TAP version 13
# Subtest: ok
ok 1 - ok
  ---
  duration_ms: 0.319959
  type: 'test'
  ...
1..1
# tests 1
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 47.003625
`;

test("pickLines: TAP failure keeps the failing test, its assertion and the summary", () => {
  assert.deepEqual(pickLines(TAP_FAILING), [
    "    not ok 1 - child breaks",
    "      location: '/tmp/t.test.mjs:5:11'",
    "      error: |-",
    "        Expected values to be strictly equal:",
    "",
    "        2 !== 3",
    "",
    "      expected: 3",
    "      actual: 2",
    "      operator: 'strictEqual'",
    "# tests 3",
    "# suites 0",
    "# pass 1",
    "# fail 2",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 44.717792",
  ]);
});

test("pickLines: TAP pass returns only the summary", () => {
  assert.deepEqual(pickLines(TAP_PASSING), [
    "# tests 1",
    "# suites 0",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 47.003625",
  ]);
});

// Real `node --test --test-reporter=spec` output with FORCE_COLOR set, so the colour codes are kept.
const SPEC_FAILING = [
  "\x1b[32m✔ adds \x1b[90m(0.283916ms)\x1b[39m\x1b[39m",
  "▶ parent",
  "  \x1b[31m✖ child breaks \x1b[90m(0.298167ms)\x1b[39m\x1b[39m",
  "\x1b[31m✖ parent \x1b[90m(0.434791ms)\x1b[39m\x1b[39m",
  "\x1b[34mℹ tests 3\x1b[39m",
  "\x1b[34mℹ suites 0\x1b[39m",
  "\x1b[34mℹ pass 1\x1b[39m",
  "\x1b[34mℹ fail 2\x1b[39m",
  "\x1b[34mℹ duration_ms 40.440583\x1b[39m",
  "",
  "\x1b[31m✖ failing tests:\x1b[39m",
  "",
  "test at t.test.mjs:4:39",
  "\x1b[31m✖ child breaks \x1b[90m(0.298167ms)\x1b[39m\x1b[39m",
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  "  ",
  "  2 !== 3",
  "  ",
  "      at TestContext.<anonymous> (file:///private/tmp/s8spec/t.test.mjs:4:73)",
  "      at Test.runInAsyncScope (node:async_hooks:214:14) {",
  "    generatedMessage: true,",
  "    code: 'ERR_ASSERTION',",
  "    actual: 2,",
  "    expected: 3,",
  "    operator: 'strictEqual',",
  "    diff: 'simple'",
  "  }",
  "",
].join("\n");

test("pickLines: spec failure keeps the failing tests section without stack frames, then the summary", () => {
  assert.deepEqual(pickLines(SPEC_FAILING), [
    "✖ failing tests:",
    "",
    "test at t.test.mjs:4:39",
    "✖ child breaks (0.298167ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "  ",
    "  2 !== 3",
    "  ",
    "    generatedMessage: true,",
    "    code: 'ERR_ASSERTION',",
    "    actual: 2,",
    "    expected: 3,",
    "    operator: 'strictEqual',",
    "    diff: 'simple'",
    "  }",
    "ℹ tests 3",
    "ℹ suites 0",
    "ℹ pass 1",
    "ℹ fail 2",
    "ℹ duration_ms 40.440583",
  ]);
});

test("pickLines: unrecognised output falls back to the last max lines", () => {
  const output = Array.from({ length: 100 }, (_, i) => `\x1b[1mline ${i}\x1b[22m`).join("\n") + "\n";
  assert.deepEqual(pickLines(output, 5), ["line 95", "line 96", "line 97", "line 98", "line 99"]);
});

test("pickLines: failures past the cap are cut with a note, the summary is kept", () => {
  const failures = Array.from(
    { length: 40 },
    (_, i) =>
      `not ok ${i + 1} - case ${i}\n  ---\n  location: '/tmp/t.test.mjs:${i}:1'\n  error: 'boom'\n` +
      `  expected: 1\n  actual: 2\n  stack: |-\n    x\n  ...`,
  ).join("\n");
  const picked = pickLines(`TAP version 13\n${failures}\n1..40\n# tests 40\n# pass 0\n# fail 40\n`);
  assert.equal(picked.length, 80);
  assert.equal(picked[0], "not ok 1 - case 0");
  assert.deepEqual(picked.slice(-4), ["# tests 40", "# pass 0", "# fail 40", "… 124 more lines in the log"]);
});

// Real `node --test` TAP output when a test file crashes on load (`import "./missing.mjs"`): the cause
// is only in the `# ` comments before `# Subtest:`; the YAML just says `error: 'test failed'`.
const TAP_LOAD_CRASH = `TAP version 13
# node:internal/modules/esm/resolve:274
#     throw new ERR_MODULE_NOT_FOUND(
#           ^
# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/missing.mjs' imported from /tmp/bad.test.mjs
#     at finalizeResolution (node:internal/modules/esm/resolve:274:11)
#     at ModuleJob._link (node:internal/modules/esm/module_job:182:49) {
#   code: 'ERR_MODULE_NOT_FOUND',
#   url: 'file:///tmp/missing.mjs'
# }
# Node.js v22.22.0
# Subtest: bad.test.mjs
not ok 1 - bad.test.mjs
  ---
  duration_ms: 35.902041
  type: 'test'
  location: '/tmp/bad.test.mjs:1:1'
  failureType: 'testCodeFailure'
  exitCode: 1
  signal: ~
  error: 'test failed'
  code: 'ERR_TEST_FAILURE'
  ...
# Subtest: ok
ok 2 - ok
  ---
  duration_ms: 0.697583
  type: 'test'
  ...
1..2
# tests 2
# pass 1
# fail 1
`;

test("pickLines: a test file that crashes on load keeps the crash comments without stack frames", () => {
  assert.deepEqual(pickLines(TAP_LOAD_CRASH), [
    "# node:internal/modules/esm/resolve:274",
    "#     throw new ERR_MODULE_NOT_FOUND(",
    "#           ^",
    "# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/missing.mjs' imported from /tmp/bad.test.mjs",
    "#   code: 'ERR_MODULE_NOT_FOUND',",
    "#   url: 'file:///tmp/missing.mjs'",
    "# }",
    "# Node.js v22.22.0",
    "not ok 1 - bad.test.mjs",
    "  location: '/tmp/bad.test.mjs:1:1'",
    "  error: 'test failed'",
    "# tests 2",
    "# pass 1",
    "# fail 1",
  ]);
});

test("spawnPlan runs a multi-argument command directly on Linux", () => {
  // No shell, so arguments reach the program untouched.
  assert.deepEqual(spawnPlan(["npm", "test"], "linux"), { command: "npm", args: ["test"], shell: false });
});

test("spawnPlan sends a multi-argument command through one shell line on Windows", () => {
  // npm is npm.cmd on Windows, which Node can only start through a shell.
  assert.deepEqual(spawnPlan(["npm", "test"], "win32"), { command: 'npm ^"test^"', args: [], shell: true });
});

test("spawnPlan keeps a single string with a space as a shell command on every platform", () => {
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(spawnPlan(["npm test -- a b"], platform), { command: "npm test -- a b", args: [], shell: true }, platform);
  }
});

test("spawnPlan caret-escapes Windows arguments so cmd.exe sees no quote toggle or operator", () => {
  const line = (...args: string[]) => spawnPlan(args, "win32").command;
  assert.equal(line("C:\\Program Files\\x.exe", "a b"), '"C:\\Program Files\\x.exe" ^"a^ b^"');
  assert.equal(line("say", 'say "hi"'), 'say ^"say^ \\^"hi\\^"^"');
  // An odd number of quotes must not let the `&` or `|` after it run: every quote and operator is escaped.
  assert.equal(line("node", 'a"&echo INJECTED'), 'node ^"a\\^"^&echo^ INJECTED^"');
  assert.equal(line("node", 'x"|y'), 'node ^"x\\^"^|y^"');
  // A backslash right before the closing quote is doubled so it does not escape it.
  assert.equal(line("dir", "C:\\my dir\\"), 'dir ^"C:\\my^ dir\\\\^"');
  assert.equal(line("echo", ""), 'echo ^"^"');
});

test("spawnPlan doubles the carets for a .cmd shim, which re-parses its arguments through cmd", () => {
  const resolve = (command: string) => (command === "npm" ? "C:\\nodejs\\npm.cmd" : command);
  assert.equal(spawnPlan(["npm", "a&b"], "win32", resolve).command, 'npm ^^^"a^^^&b^^^"');
  assert.equal(spawnPlan(["node", "a&b"], "win32", resolve).command, 'node ^"a^&b^"');
});
