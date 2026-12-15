import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { main, scoreRepo } from "./score.mjs";

const git = (cwd, ...args) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], { cwd, encoding: "utf8" });

// Makes a temp git repo, writes `files` (path -> text) and commits them; no files means no commit.
function withRepo(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "compat-"));
  try {
    git(dir, "init", "-q");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    if (Object.keys(files).length) {
      assert.equal(git(dir, "add", "-A").status, 0);
      const commit = git(dir, "commit", "-q", "-m", "init");
      assert.equal(commit.status, 0, commit.stderr);
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const failing = (result) => result.checks.filter((c) => !c.pass).map((c) => c.id);

// Arrange: git init only. Assert: an empty repo is 0, not the 10 file-size would give on no files.
test("a repo with no commit scores 0, every check failing, each with a fix", () => {
  withRepo({}, (dir) => {
    const result = scoreRepo(dir);
    assert.equal(result.commit, null);
    assert.equal(result.score, 0);
    assert.equal(result.checks.length, 8);
    assert.deepEqual(failing(result), result.checks.map((c) => c.id));
    assert.ok(result.checks.every((c) => c.fix.length > 0));
  });
});

test("a folder that does not exist is a clear error, not a spawn failure", () => {
  assert.throws(() => scoreRepo(join(tmpdir(), "compat-missing-folder-xyz")), /not a git repository/);
});

test("a folder that is not a git repo is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "compat-plain-"));
  try {
    assert.throws(() => scoreRepo(dir), /not a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const passing = (result) => result.checks.filter((c) => c.pass).map((c) => c.id);

// Proves the presence checks read the committed file list.
test("committed AGENTS.md, CONTEXT.md and a CI workflow pass their checks", () => {
  withRepo({ "AGENTS.md": "x", "CONTEXT.md": "x", ".github/workflows/ci.yml": "x" }, (dir) => {
    assert.deepEqual(passing(scoreRepo(dir)).filter((id) => id !== "file-size"), ["agent-notes", "vocabulary", "ci-workflow"]);
  });
});

test("CLAUDE.md counts as agent notes and a README glossary heading counts as vocabulary", () => {
  withRepo({ "CLAUDE.md": "x", "README.md": "# App\n\n## Glossary\n\nterms" }, (dir) => {
    const ids = passing(scoreRepo(dir));
    assert.ok(ids.includes("agent-notes"));
    assert.ok(ids.includes("vocabulary"));
  });
  withRepo({ "README.md": "# App\n\nSee the glossary elsewhere." }, (dir) => {
    assert.ok(!passing(scoreRepo(dir)).includes("vocabulary"));
  });
  // Legal "terms" headings are not a vocabulary index; a heading that is just "Terms" is.
  withRepo({ "README.md": "# App\n\n## Terms of Service\n\n## License terms\n" }, (dir) => {
    assert.ok(!passing(scoreRepo(dir)).includes("vocabulary"));
  });
  withRepo({ "README.md": "# App\n\n## Terms\n" }, (dir) => {
    assert.ok(passing(scoreRepo(dir)).includes("vocabulary"));
  });
});

// Proves HEAD-only: a late working-tree file changes nothing, and a committed file deleted from the
// working tree still counts.
test("an AGENTS.md added to the working tree after the commit does not count", () => {
  withRepo({ "README.md": "x" }, (dir) => {
    const before = scoreRepo(dir);
    writeFileSync(join(dir, "AGENTS.md"), "late");
    assert.deepEqual(scoreRepo(dir), before);
    assert.ok(failing(before).includes("agent-notes"));
  });
  withRepo({ "AGENTS.md": "x" }, (dir) => {
    unlinkSync(join(dir, "AGENTS.md"));
    assert.ok(passing(scoreRepo(dir)).includes("agent-notes"));
  });
});

// Proves npm's stub is not a test, and a Makefile target is the fallback.
test("a real test script passes, npm's stub does not, and a Makefile target is the fallback", () => {
  const pkg = (scripts) => JSON.stringify({ scripts });
  withRepo({ "package.json": pkg({ test: "node --test", typecheck: "tsc" }) }, (dir) => {
    const ids = passing(scoreRepo(dir));
    assert.ok(ids.includes("test-command") && ids.includes("typecheck-or-lint"));
  });
  withRepo({ "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1', lint: "eslint ." }) }, (dir) => {
    const ids = passing(scoreRepo(dir));
    assert.ok(!ids.includes("test-command"));
    assert.ok(ids.includes("typecheck-or-lint"));
  });
  withRepo({ Makefile: "test:\n\tpytest\nlint:\n\truff .\n" }, (dir) => {
    const ids = passing(scoreRepo(dir));
    assert.ok(ids.includes("test-command") && ids.includes("typecheck-or-lint"));
  });
  // A typecheck: target alone satisfies the check; a `test := x` variable is not a test target.
  withRepo({ Makefile: "test := x\ntypecheck:\n\ttsc\n" }, (dir) => {
    const ids = passing(scoreRepo(dir));
    assert.ok(!ids.includes("test-command"));
    assert.ok(ids.includes("typecheck-or-lint"));
  });
});

test("pipeline-verify needs a parseable pipeline.json with a verify key", () => {
  const has = (files) => withRepo(files, (dir) => passing(scoreRepo(dir)).includes("pipeline-verify"));
  assert.equal(has({ ".orchestrator/pipeline.json": '{"verify":{"commands":["npm test"]}}' }), true);
  assert.equal(has({ ".orchestrator/pipeline.json": '{"rules":[]}' }), false);
  assert.equal(has({ ".orchestrator/pipeline.json": "{not json" }), false);
});

// Proves either MCP config file registers testorch, and another server name does not.
test("testorch passes when test-orchestrator is registered in .mcp.json or .cursor/mcp.json", () => {
  const servers = (name) => JSON.stringify({ mcpServers: { [name]: { command: "node" } } });
  const has = (files) => withRepo(files, (dir) => passing(scoreRepo(dir)).includes("testorch"));
  assert.equal(has({ ".mcp.json": servers("test-orchestrator") }), true);
  assert.equal(has({ ".cursor/mcp.json": servers("test-orchestrator") }), true);
  assert.equal(has({ ".mcp.json": servers("other") }), false);
});

test("a 1,000-line source file fails file-size and is named; 999 lines and node_modules pass", () => {
  const lines = (n) => "x\n".repeat(n);
  withRepo({ "src/big.ts": lines(1000) }, (dir) => {
    const check = scoreRepo(dir).checks.find((c) => c.id === "file-size");
    assert.equal(check.pass, false);
    assert.match(check.detail, /src\/big\.ts.*1000/);
  });
  withRepo({ "src/ok.ts": lines(999), "node_modules/dep/huge.js": lines(5000) }, (dir) => {
    assert.ok(passing(scoreRepo(dir)).includes("file-size"));
  });
  // Generated and vendored paths are ignored.
  withRepo({ "a.min.js": lines(5000), "dist/o.js": lines(5000), "build/o.js": lines(5000), "vendor/v.go": lines(5000) }, (dir) => {
    assert.ok(passing(scoreRepo(dir)).includes("file-size"));
  });
  // The largest of several files is the one named.
  withRepo({ "src/a.ts": lines(1200), "src/b.ts": lines(1500), "src/c.ts": lines(10) }, (dir) => {
    assert.match(scoreRepo(dir).checks.find((c) => c.id === "file-size").detail, /src\/b\.ts.*1500/);
  });
});

// git quotes non-ASCII paths by default; the big file must still be found.
test("a 1,000-line source file with a non-ASCII name fails file-size", () => {
  withRepo({ "src/café.ts": "x\n".repeat(1000) }, (dir) => {
    assert.match(scoreRepo(dir).checks.find((c) => c.id === "file-size").detail, /1000/);
  });
});

test(".gitlab-ci.yml counts as a CI workflow", () => {
  withRepo({ ".gitlab-ci.yml": "x" }, (dir) => {
    assert.ok(passing(scoreRepo(dir)).includes("ci-workflow"));
  });
});

const FULL = {
  "AGENTS.md": "x",
  "CONTEXT.md": "x",
  "package.json": JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc" } }),
  ".orchestrator/pipeline.json": '{"verify":{}}',
  ".mcp.json": JSON.stringify({ mcpServers: { "test-orchestrator": {} } }),
  ".github/workflows/ci.yml": "x",
  "src/a.ts": "x\n",
};

// FULL is every check passing: 100. PARTIAL drops two: 100 - 10 - 10 = 80.
const { "CONTEXT.md": _c, ".github/workflows/ci.yml": _w, ...PARTIAL } = FULL;

test("a fully set-up repo scores 100; without CONTEXT.md and CI it scores 80 with exactly those failing", () => {
  withRepo(FULL, (dir) => {
    const result = scoreRepo(dir);
    assert.equal(result.score, 100);
    assert.deepEqual(failing(result), []);
  });
  withRepo(PARTIAL, (dir) => {
    const result = scoreRepo(dir);
    assert.equal(result.score, 80);
    assert.deepEqual(failing(result), ["vocabulary", "ci-workflow"]);
  });
});

// Proves the CLI report names the score, the short sha and each failing check's fix.
test("main prints the score line and each failing check's fix, and exits 1 outside a repo", () => {
  withRepo(PARTIAL, (dir) => {
    const out = [];
    assert.equal(main([dir], (l) => out.push(l)), 0);
    const sha = git(dir, "rev-parse", "--short=7", "HEAD").stdout.trim();
    assert.match(out.join("\n"), new RegExp(`^score 80/100 at ${sha}`));
    for (const c of scoreRepo(dir).checks.filter((x) => !x.pass)) assert.ok(out.join("\n").includes(c.fix));
  });
  const plain = mkdtempSync(join(tmpdir(), "compat-plain-"));
  try {
    const errs = [];
    assert.equal(main([plain], () => {}, (m) => errs.push(m)), 1);
    assert.match(errs[0], /not a git repository/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

// Proves --json prints the whole result (commit, score, checks) as one parseable document, not the text report.
test("main with --json prints JSON that parses to { commit, score, checks }", () => {
  withRepo(PARTIAL, (dir) => {
    const out = [];
    assert.equal(main([dir, "--json"], (l) => out.push(l)), 0);
    const parsed = JSON.parse(out.join("\n"));
    assert.deepEqual(Object.keys(parsed).sort(), ["checks", "commit", "score"]);
    assert.equal(parsed.commit, git(dir, "rev-parse", "HEAD").stdout.trim());
    assert.equal(parsed.score, 80);
    assert.deepEqual(parsed.checks, scoreRepo(dir).checks);
  });
});
