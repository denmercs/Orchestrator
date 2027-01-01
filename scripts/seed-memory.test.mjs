import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs, run } from "./seed-memory.mjs";

test("parseArgs maps flags to analyze options", () => {
  assert.deepEqual(parseArgs(["--as-of", "2026-01-02", "--cap", "1.5", "--exclude", "s7"]), {
    asOf: "2026-01-02",
    costCap: 1.5,
    excludeStory: "s7",
  });
  assert.deepEqual(parseArgs([]), { asOf: undefined, costCap: 3, excludeStory: undefined });
});

test("run prints the cap before analyze, then the result", async () => {
  const lines = [];
  const calls = [];
  const analyze = async (root, opts) => {
    lines.push("analyze");
    calls.push({ root, opts });
    return { written: ["a", "b"], removed: ["c"], skipped: [], summary: "", spentUsd: 0.12345, stopped: "cap" };
  };
  await run(["--cap", "2"], { analyze, log: (l) => lines.push(l), root: "/repo" });
  assert.equal(lines[0], "cost cap $2.00");
  assert.equal(lines[1], "analyze");
  assert.equal(calls[0].root, "/repo");
  assert.equal(calls[0].opts.costCap, 2);
  const out = lines.slice(2).join("\n");
  assert.match(out, /written 2/);
  assert.match(out, /removed 1/);
  assert.match(out, /skipped 0/);
  assert.match(out, /\$0\.1235/);
  assert.match(out, /stopped at cap/);
});

test("run reports an error stop and defaults the cap to $3", async () => {
  const lines = [];
  const analyze = async () => ({ written: [], removed: [], skipped: [], summary: "", spentUsd: 0, stopped: "error" });
  await run([], { analyze, log: (l) => lines.push(l), root: "/repo" });
  assert.equal(lines[0], "cost cap $3.00");
  assert.match(lines.join("\n"), /stopped: error/);
});

test("parseArgs rejects a cap that is not a non-negative number, so the run can never go uncapped", () => {
  for (const argv of [["--cap", "abc"], ["--cap"], ["--cap", "-1"], ["--cap", "Infinity"], ["--cap", ""]]) {
    assert.throws(() => parseArgs(argv), /--cap/, argv.join(" "));
  }
  assert.equal(parseArgs(["--cap", "0"]).costCap, 0);
});

test("run prints a usage error and does not analyze on a bad cap", async () => {
  const lines = [];
  let analyzed = false;
  const code = await run(["--cap", "abc"], { analyze: async () => { analyzed = true; }, log: (l) => lines.push(l), root: "/repo" }).then(
    () => 0,
    (e) => e.exitCode ?? 1,
  );
  assert.equal(analyzed, false);
  assert.notEqual(code, 0);
  assert.match(lines.join("\n"), /--cap/);
});

test("parseArgs rejects an --as-of that is not a date, so a typo cannot drop every observation", () => {
  for (const argv of [["--as-of", "nope"], ["--as-of"], ["--as-of", ""]]) {
    assert.throws(() => parseArgs(argv), /--as-of/, argv.join(" "));
  }
  assert.equal(parseArgs(["--as-of", "2026-01-02"]).asOf, "2026-01-02");
});

test("parseArgs maps --repo and --dry-run, and defaults them off", () => {
  assert.deepEqual(parseArgs(["--repo", "/some/repo", "--dry-run"]), {
    asOf: undefined,
    costCap: 3,
    excludeStory: undefined,
    repo: "/some/repo",
    dryRun: true,
  });
  assert.equal(parseArgs([]).repo, undefined);
  assert.equal(parseArgs([]).dryRun, undefined);
  assert.throws(() => parseArgs(["--repo"]), /--repo/);
});

test("run with --repo analyzes that repo instead of the current folder", async () => {
  const calls = [];
  const analyze = async (root, opts) => {
    calls.push({ root, opts });
    return { written: [], removed: [], skipped: [], summary: "", spentUsd: 0, stopped: null };
  };
  await run(["--repo", "/other"], { analyze, log: () => {}, root: "/here" });
  assert.equal(calls[0].root, "/other");
  assert.equal(calls[0].opts.memoryRoot, undefined);
});

test("run with --dry-run writes to a temp folder without corrections, prints the areas and deletes the folder", async () => {
  const lines = [];
  const calls = [];
  const analyze = async (root, opts) => {
    calls.push({ root, opts });
    return {
      written: ["areas/src", "areas/tests", "decisions/x", "notes/y", "notes/z"],
      removed: [],
      skipped: [],
      summary: "",
      spentUsd: 0,
      stopped: null,
    };
  };
  await run(["--repo", "/other", "--dry-run"], { analyze, log: (l) => lines.push(l), root: "/here" });
  assert.equal(calls[0].root, "/other");
  assert.equal(calls[0].opts.corrections, false);
  assert.notEqual(calls[0].opts.memoryRoot, undefined);
  assert.equal(existsSync(calls[0].opts.memoryRoot), false);
  const out = lines.join("\n");
  assert.match(out, /dry run: nothing written/);
  assert.match(out, /cost cap \$0\.00 \(dry run, no model\)/);
  assert.doesNotMatch(out, /cost cap \$3\.00/);
  assert.match(out, /areas: 2 \(src, tests\)/);
  assert.match(out, /decisions: 1/);
  assert.match(out, /notes: 2/);
});

test("a real dry run leaves the repo without .harness/memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-dry-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.py"), "x = 1\n");
    writeFileSync(join(dir, "README.md"), "# tiny\n");
    git("add", "-A");
    git("commit", "-q", "-m", "start");
    const lines = [];
    await run(["--repo", dir, "--dry-run"], { log: (l) => lines.push(l), root: "/unused" });
    assert.match(lines.join("\n"), /dry run: nothing written/);
    assert.match(lines.join("\n"), /areas: \d+ \(.*src/);
    assert.equal(existsSync(join(dir, ".harness", "memory")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
