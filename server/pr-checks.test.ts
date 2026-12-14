import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeStub } from "../test-support/platform.mjs";
import { briefCiLog, gh, ghCommands, postCommitStatus, prCheckUrls, prStatus } from "./pr-checks";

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

test("postCommitStatus posts state, context and a description cut to 140 through gh api", async () => {
  // Arrange
  const dir = mkdtempSync(join(tmpdir(), "gh-status-"));
  const out = join(dir, "argv.json");
  const before = process.env.GH_BIN;
  process.env.GH_BIN = nodeStub(dir, "gh.mjs", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));`);
  try {
    // Act
    await postCommitStatus(dir, "abc123", "pending", "orchestrator/verify", "x".repeat(200));
    // Assert
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [
      "api", "-X", "POST", "repos/{owner}/{repo}/statuses/abc123",
      "-f", "state=pending", "-f", "context=orchestrator/verify", "-f", `description=${"x".repeat(140)}`,
    ]);
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prStatus ignores its own orchestrator/verify status, pending or failing", async () => {
  for (const state of ["PENDING", "FAILURE"]) {
    // Arrange
    const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
    const before = process.env.GH_BIN;
    const row = {
      number: 7, url: "u", state: "OPEN", headRefOid: "h1",
      statusCheckRollup: [
        { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-01-01T00:00:00Z" },
        { __typename: "StatusContext", context: "orchestrator/verify", state, startedAt: "2026-01-01T00:00:01Z" },
      ],
    };
    process.env.GH_BIN = nodeStub(dir, "gh.mjs", `process.stdout.write(${JSON.stringify(JSON.stringify(row))});`);
    try {
      // Act
      const status = await prStatus(dir, 7);
      // Assert
      assert.equal(status?.state, "green", state);
      assert.deepEqual(status?.failing, []);
    } finally {
      if (before === undefined) delete process.env.GH_BIN;
      else process.env.GH_BIN = before;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("prCheckUrls lists each check's name, URL and outcome, keeping the newest of a repeated check", async () => {
  // Arrange: a gh stub with a rollup holding a workflow check run twice (push and pull_request) and a commit status.
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  const before = process.env.GH_BIN;
  const rollup = [
    { __typename: "CheckRun", workflowName: "CI", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://example.test/runs/1", completedAt: "2026-01-01T00:00:00Z" },
    { __typename: "CheckRun", workflowName: "CI", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://example.test/runs/2", completedAt: "2026-01-02T00:00:00Z" },
    { __typename: "StatusContext", context: "GitGuardian", state: "SUCCESS", targetUrl: "https://example.test/gg", startedAt: "2026-01-01T00:00:00Z" },
  ];
  process.env.GH_BIN = nodeStub(dir, "gh.mjs", `process.stdout.write(JSON.stringify({ url: "https://example.test/pr/7", statusCheckRollup: ${JSON.stringify(rollup)} }));`);
  try {
    // Act
    const result = await prCheckUrls(dir, 7);
    // Assert
    assert.deepEqual(result, {
      url: "https://example.test/pr/7",
      checks: [
        { name: "CI / test", url: "https://example.test/runs/2", outcome: "SUCCESS" },
        { name: "GitGuardian", url: "https://example.test/gg", outcome: "SUCCESS" },
      ],
    });
  } finally {
    if (before === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
