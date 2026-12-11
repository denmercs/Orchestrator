import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWLIST_PATH, checkSizes, countLines, isGuarded, listRepoFiles } from "./size-guard.ts";

test("countLines gives the same count for LF and CRLF text", () => {
  // A Windows checkout must count the same as CI.
  assert.equal(countLines("a\nb\nc\n"), 3);
  assert.equal(countLines("a\r\nb\r\nc\r\n"), 3);
});

test("countLines counts a last line with or without a final newline", () => {
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
});

test("countLines gives 0 for empty text", () => {
  assert.equal(countLines(""), 0);
});

test("isGuarded accepts the five source extensions", () => {
  for (const ext of ["ts", "tsx", "js", "mjs", "cjs"]) {
    assert.equal(isGuarded(`server/x.${ext}`), true, ext);
  }
});

test("isGuarded rejects docs, data and excluded folders", () => {
  for (const path of [
    "CONTEXT.md",
    "package.json",
    "node_modules/pkg/index.js",
    "web/vendor/lib.js",
    "test-orchestrator/fixtures/big.ts",
    "packages/x/node_modules/y.js",
    "sub/web/vendor/lib.js",
  ]) {
    assert.equal(isGuarded(path), false, path);
  }
});

test("checkSizes passes a clean list, including a file at exactly 1,000 lines", () => {
  const files = [
    { path: "server/a.ts", lines: 10 },
    { path: "server/b.ts", lines: 1000 },
  ];
  assert.deepEqual(checkSizes(files, {}), []);
});

test("checkSizes tells the author to split an unlisted file over 1,000 lines", () => {
  assert.deepEqual(checkSizes([{ path: "server/x.ts", lines: 1042 }], {}), [
    "server/x.ts has 1,042 lines (limit 1,000). Split it before merging.",
  ]);
});

test("checkSizes fails a 1,001-line CRLF text the same way as LF", () => {
  const crlf = "x\r\n".repeat(1001);
  const lf = "x\n".repeat(1001);
  const messages = (text: string) => checkSizes([{ path: "server/x.ts", lines: countLines(text) }], {});
  assert.deepEqual(messages(crlf), ["server/x.ts has 1,001 lines (limit 1,000). Split it before merging."]);
  assert.deepEqual(messages(crlf), messages(lf));
});

const ALLOW = "test-support/size-allowlist.json";

test("checkSizes fails an allowlisted file over its ceiling", () => {
  assert.deepEqual(checkSizes([{ path: "a.ts", lines: 2101 }], { "a.ts": 2100 }), [
    `a.ts has 2,101 lines (ceiling 2,100). Split it, or raise its ceiling in ${ALLOW} and say why in the PR body.`,
  ]);
});

test("checkSizes asks to remove an entry whose file is at or under the limit", () => {
  assert.deepEqual(checkSizes([{ path: "a.ts", lines: 1000 }], { "a.ts": 1000 }), [
    `a.ts has 1,000 lines, at or under the limit of 1,000: remove its entry from ${ALLOW}.`,
  ]);
});

test("checkSizes asks to remove an entry whose file is gone", () => {
  assert.deepEqual(checkSizes([], { "gone.ts": 1200 }), [
    `gone.ts no longer exists: remove its entry from ${ALLOW}.`,
  ]);
});

test("checkSizes asks to lower a ceiling 50 or more lines above the file, not 49", () => {
  assert.deepEqual(checkSizes([{ path: "a.ts", lines: 1150 }], { "a.ts": 1200 }), [
    `a.ts has 1,150 lines, 50 under its ceiling 1,200: lower its ceiling to 1,150.`,
  ]);
  assert.deepEqual(checkSizes([{ path: "a.ts", lines: 1151 }], { "a.ts": 1200 }), []);
  assert.deepEqual(checkSizes([{ path: "a.ts", lines: 1200 }], { "a.ts": 1200 }), []);
});

test("checkSizes reports several problems at once, sorted by path", () => {
  const messages = checkSizes(
    [
      { path: "z.ts", lines: 1500 },
      { path: "m.ts", lines: 900 },
    ],
    { "m.ts": 1100, "a-gone.ts": 1300 },
  );
  assert.equal(messages.length, 3);
  assert.match(messages[0], /^a-gone\.ts /);
  assert.match(messages[1], /^m\.ts /);
  assert.match(messages[2], /^z\.ts /);
});

test("the repo's source files respect the size limit and the allowlist", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const allowlist = JSON.parse(readFileSync(join(root, ALLOWLIST_PATH), "utf8")) as Record<string, number>;
  const problems = checkSizes(listRepoFiles(root), allowlist);
  assert.equal(problems.length, 0, `\n${problems.join("\n")}`);
});
