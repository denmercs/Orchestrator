import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeStub } from "../test-support/platform.mjs";
import { briefCiLog, gh, ghCommands, prStatus } from "./pr-checks";

// `gh run view --log-failed` prefixes every line with `<job>\t<step>\t<timestamp> `.
const prefix = (line: string) => `test\tRun npm test\t2026-10-08T12:00:00.1234567Z ${line}`;

test("briefCiLog strips gh prefixes and keeps a failure far from the end", () => {
  const log = [
    "TAP version 13",
    "# Subtest: breaks",
    "not ok 1 - breaks",
    "  ---",
    "  location: '/repo/a.test.ts:3:1'",
    "  error: 'Expected values to be strictly equal'",
    "  stack: |-",
    "    at TestContext.<anonymous> (/repo/a.test.ts:4:10)",
    "  ...",
    ...Array.from({ length: 200 }, (_, i) => `# Subtest: passes ${i}\nok ${i + 2} - passes ${i}`).join("\n").split("\n"),
    "1..201",
    "# tests 201",
    "# pass 200",
    "# fail 1",
    "# duration_ms 50",
  ]
    .map(prefix)
    .join("\n");
  assert.ok(log.indexOf("not ok 1 - breaks") < log.length - 4000);

  const brief = briefCiLog(log);

  assert.ok(brief.includes("not ok 1 - breaks"));
  assert.ok(brief.includes("  error: 'Expected values to be strictly equal'"));
  assert.ok(brief.includes("# fail 1"));
  assert.ok(!brief.includes("Run npm test"));
  assert.ok(!brief.includes("2026-10-08T"));
  assert.ok(!brief.includes("stack:"));
});

test("briefCiLog strips the prefix gh writes with a BOM before the timestamp", () => {
  assert.equal(briefCiLog("test\tRun npm test\t﻿2026-10-08T12:00:00.1234567Z hello"), "hello");
});

test("briefCiLog caps unrecognised output at 4000 characters", () => {
  const log = Array.from({ length: 100 }, (_, i) => prefix(`${i} ${"x".repeat(1000)}`)).join("\n");
  const brief = briefCiLog(log);
  assert.ok(brief.length <= 4000, `got ${brief.length} chars`);
  assert.ok(brief.endsWith("x".repeat(100)));
});

test("gh runs a script GH_BIN through node, so a stub works on every OS", async () => {
  // Arrange: a Node stub that echoes its arguments.
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  const before = process.env.GH_BIN;
  process.env.GH_BIN = nodeStub(dir, "gh.mjs", `process.stdout.write("stub:" + process.argv.slice(2).join(","));`);
  try {
    // Act
    const out = await gh(["x", "y"], dir);
    // Assert
    assert.equal(out, "stub:x,y");
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gh fails with ENOENT when GH_BIN points at a missing stub, and tries nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  const before = process.env.GH_BIN;
  process.env.GH_BIN = join(dir, "missing-gh");
  try {
    await assert.rejects(gh(["--version"], dir), { code: "ENOENT" });
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prStatus reports the merge commit of a merged PR", async () => {
  // Arrange: a gh stub that, like gh, only returns the fields asked for in --json.
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  const before = process.env.GH_BIN;
  process.env.GH_BIN = nodeStub(
    dir,
    "gh.mjs",
    `const asked = process.argv[process.argv.indexOf("--json") + 1].split(",");
const all = { number: 7, url: "https://example.test/pr/7", state: "MERGED", headRefOid: "head123", mergedAt: "2026-01-01T00:00:00Z", mergeCommit: { oid: "merge456" } };
process.stdout.write(JSON.stringify(Object.fromEntries(asked.filter((key) => key in all).map((key) => [key, all[key]]))));`,
  );
  try {
    // Act
    const status = await prStatus(dir, 7);
    // Assert: the merge commit is exposed next to the state it belongs to.
    assert.equal(status?.state, "merged");
    assert.equal(status?.mergeCommit, "merge456");
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ghCommands runs only a set GH_BIN (a script through node), and falls back to gh when unset", () => {
  const before = process.env.GH_BIN;
  try {
    // A script override is the only command, started by node.
    process.env.GH_BIN = "/tmp/stub/gh.mjs";
    assert.deepEqual(ghCommands(["x"]), [{ file: process.execPath, args: ["/tmp/stub/gh.mjs", "x"] }]);

    // A plain path is the only command, run as itself.
    process.env.GH_BIN = "/opt/custom/gh";
    assert.deepEqual(ghCommands(["x"]), [{ file: "/opt/custom/gh", args: ["x"] }]);

    // No override: only the real-gh fallbacks, in order.
    delete process.env.GH_BIN;
    assert.deepEqual(ghCommands(["x"]).map((command) => command.file), ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]);
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
  }
});
