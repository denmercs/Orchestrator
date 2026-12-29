import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = fileURLToPath(new URL(".", import.meta.url));

test("the testorch bin runs when started through a symlinked path", () => {
  // npm links bins, so process.argv[1] is the link, not the real file; the old direct-run check missed that.
  const dir = mkdtempSync(join(tmpdir(), "testorch-link-"));
  try {
    const link = join(dir, "pkg");
    symlinkSync(here, link, "junction");
    const run = spawnSync(process.execPath, [join(link, "bin", "testorch.ts")], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 2);
    assert.match(run.stdout, /testorch test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- The package: manifest, build, and the plugin staying separate ---

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as {
  bin?: unknown;
  type?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
const runners = ["vitest", "jest", "@playwright/test", "fast-check"];

test("the manifest declares both bins, optional runner peers and no runner dependency", () => {
  // Arrange
  const manifest = readJson(join(here, "package.json"));

  // Assert: two bins pointing at the built entry files.
  assert.deepEqual(manifest.bin, { testorch: "dist/bin/testorch.js", "testorch-mcp": "dist/bin/testorch-mcp.js" });
  assert.equal(manifest.type, "module");
  // Assert: the package bundles no runner; each is an optional peer.
  for (const runner of runners) {
    assert.equal(manifest.dependencies?.[runner], undefined, `${runner} must not be a dependency`);
    assert.ok(manifest.peerDependencies?.[runner], `${runner} should be a peer dependency`);
    assert.equal(manifest.peerDependenciesMeta?.[runner]?.optional, true, `${runner} should be optional`);
  }
  // Assert: what the compiled code imports is a real dependency.
  for (const dep of ["@modelcontextprotocol/sdk", "zod", "typescript"]) assert.ok(manifest.dependencies?.[dep], `${dep} should be a dependency`);
});

const build = () => spawnSync(process.execPath, [join(here, "build.mjs")], { cwd: here, encoding: "utf8" });

test("the build emits plain JavaScript that runs under bare node, with the helpers and no tests", () => {
  // Act
  const built = build();
  assert.equal(built.status, 0, built.stderr + built.stdout);
  const dist = join(here, "dist");

  // Assert: bare node (no flags, no loader) runs the bin and prints usage.
  const run = spawnSync(process.execPath, [join(dist, "bin", "testorch.js")], { cwd: dist, encoding: "utf8" });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /usage: testorch test/);
  // Assert: the hand-written helpers sit beside the compiled files; test, live and fixture files do not.
  const all = readdirSync(dist, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"));
  for (const helper of ["argv-runner.mjs", "vitest-coverage-setup.mjs", "pin.cjs", "vitest-setup.js", "vitest.js"]) assert.ok(all.includes(helper), `dist is missing ${helper}`);
  assert.deepEqual(all.filter((f) => /\.(test|live)\.|fixtures|\.d\.[cm]?ts$/.test(f)), []);
});

// --- Packed install: the tarball, installed into a fresh repo, runs the CLI and the MCP server ---

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const sh = (command: string, args: string[], cwd: string) => {
  const run = spawnSync(command, args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
};

test("a packed install runs `testorch test` and the MCP test_changes tool in a fresh repo", { timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "testorch-pack-"));
  try {
    // Arrange: pack the package (prepack builds it).
    const packed = sh(npm, ["pack", "--pack-destination", dir, "--silent"], here);
    assert.equal(packed.status, 0, packed.stderr);
    const tarball = join(dir, packed.stdout.trim().split(/\r?\n/).pop()!);

    // Arrange: a git repo made from the recorded fixture app, plus the stub Vitest holding the recorded report.
    const repo = join(dir, "repo");
    cpSync(join(here, "fixtures", "vitest-app"), repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "packed-fixture", private: true, type: "module" }));
    const stub = join(dir, "stub-vitest");
    cpSync(join(here, "fixtures", "stub-vitest"), stub, { recursive: true });
    copyFileSync(join(here, "fixtures", "vitest-report.json"), join(stub, "report.json"));
    for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "fixture"]]) {
      assert.equal(sh("git", args, repo).status, 0, `git ${args.join(" ")}`);
    }

    // Act: install the tarball and the stub the way a user's repo would have both.
    const installed = sh(npm, ["install", "--prefer-offline", "--no-audit", "--no-fund", "--install-links", tarball, stub], repo);
    assert.equal(installed.status, 0, installed.stderr);
    const cliRun = sh("npx", ["testorch", "test", "--scope", "unit"], repo);

    // Assert: the recorded failures, and exit 1 because tests failed.
    assert.equal(cliRun.status, 1, `${cliRun.status}
${cliRun.stderr}
${cliRun.stdout}`);
    assert.match(cliRun.stdout, /cart applies a ten percent discount/);

    // Act: the same run through the installed MCP server over stdio.
    const client = new Client({ name: "pack-test", version: "0.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(repo, "node_modules", "@denmercs", "test-orchestrator", "dist", "bin", "testorch-mcp.js")], cwd: repo, stderr: "ignore" }));
    try {
      const result = (await client.callTool({ name: "test_changes", arguments: { scope: "unit" } })) as { content: { text: string }[] };
      const text = result.content.map((c) => c.text).join("");

      // Assert: same summary as the CLI printed.
      assert.equal(text.trim(), cliRun.stdout.trim());
    } finally {
      await client.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- README: the install line and the MCP config people copy ---

test("the README gives the local run line and the launcher MCP config, with no registry install", () => {
  // Arrange
  const readme = readFileSync(join(here, "README.md"), "utf8");

  // Assert: the run line points at a built checkout, and nothing installs from a registry.
  assert.match(readme, /node <Orchestrator checkout>\/test-orchestrator\/dist\/bin\/testorch\.js test/);
  assert.doesNotMatch(readme, /npx -[yp]/);
  // Assert: the MCP section names the setup skill, the launcher and both host files.
  assert.match(readme, /setup-orchestrator/);
  assert.match(readme, /"args": \["<home>\/\.orchestrator\/testorch-mcp\.mjs"\]/);
  assert.match(readme, /\.mcp\.json/);
  assert.match(readme, /\.cursor\/mcp\.json/);
  // Assert: helpers that import a runner by name need the package installed in the repo, and the README says so.
  assert.match(readme, /dev dependency/);
  // Assert: the peer runners are listed.
  for (const runner of runners) assert.ok(readme.includes(runner), `README should mention ${runner}`);
});
