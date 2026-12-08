import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runCli } from "./cli.ts";
import { createMcpServer } from "./mcp.ts";
import { orchestrator } from "./fixtures/replay.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Orchestrator } from "./types.ts";

// A client wired to a server over the in-memory transport.
async function connect(run: Orchestrator = orchestrator()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(run);
  await server.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as ToolResult;
const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("");

test("tools/list shows the four tools with the draft input names", async () => {
  // Arrange: a client on an in-memory server
  const client = await connect();
  // Act
  const { tools } = await client.listTools();
  // Assert: each tool's input names match the draft interface
  const names = Object.fromEntries(tools.map((tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()]));
  assert.deepEqual(names, {
    test_changes: ["base", "platforms", "scope", "seed", "token_budget"],
    explain: ["failure_id"],
    flake_check: ["runs", "test_id"],
    coverage_for: ["file", "symbol"],
  });
  assert.deepEqual(tools.find((t) => t.name === "explain")?.inputSchema.required, ["failure_id"]);
});

test("test_changes returns the CLI's text, and explain, flake_check and coverage_for answer for that run", async () => {
  // Arrange: the CLI's printed text for a run, and the summary whose ids the later tools are asked about
  const client = await connect(orchestrator());
  const out: string[] = [];
  await runCli(["test"], { orchestrator: orchestrator(), write: (text) => out.push(text) });
  const summary = await orchestrator().testChanges();

  // Act: the four tools in order
  const tested = await call(client, "test_changes", {});
  const explained = await call(client, "explain", { failure_id: summary.failures[0].id });
  const flaky = await call(client, "flake_check", { test_id: summary.failures[0].id, runs: 2 });
  const covered = await call(client, "coverage_for", { file: "cart.js" });

  // Assert: same text as the CLI, and each later tool answers with its detail, not "unknown"
  assert.equal(tested.isError, undefined);
  assert.equal(textOf(tested).trimEnd(), out.join("").trimEnd());
  assert.match(textOf(flaky), /^cart\.spec\.js > .* passed \d\/2 \(1 shuffled\)$/);
  assert.ok(!/unknown/i.test(textOf(explained)), textOf(explained));
  assert.ok(textOf(explained).includes("cart.spec.js:14"));
  assert.ok(textOf(covered).includes("cart.js#applyDiscount"));
});

test("test_changes passes valid platforms to the orchestrator", async () => {
  // Arrange
  const requests: unknown[] = [];
  const spy: Orchestrator = { ...orchestrator(), testChanges: async (request?: unknown) => { requests.push(request); return orchestrator().testChanges(); } };
  const client = await connect(spy);

  // Act
  await call(client, "test_changes", { platforms: ["ios"] });

  // Assert
  assert.deepEqual((requests[0] as { platforms?: string[] }).platforms, ["ios"]);
});

test("a bad input or a config error is an error result and a later call still works", async () => {
  // Arrange: an orchestrator whose test_changes throws a config error
  const broken: Orchestrator = { ...orchestrator(), testChanges: async () => { throw new OrchestratorConfigError("bad config"); } };
  const client = await connect(broken);

  // Act: three bad inputs, the config error, then a good call
  const wrongType = await call(client, "flake_check", { test_id: "x", runs: "many" });
  const missing = await call(client, "explain", {});
  const scope = await call(client, "test_changes", { scope: "nope" });
  const platform = await call(client, "test_changes", { platforms: ["mac"] });
  const config = await call(client, "test_changes", {});
  const later = await call(client, "coverage_for", { file: "cart.js" });

  // Assert: each is an error naming the problem, and the server still answers
  assert.equal(wrongType.isError, true);
  assert.match(textOf(wrongType), /runs/);
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /failure_id/);
  assert.equal(scope.isError, true);
  assert.match(textOf(scope), /scope/);
  assert.equal(platform.isError, true);
  assert.match(textOf(platform), /platforms/);
  assert.match(textOf(platform), /expected one of web, ios, android, android-tv, tvos/);
  assert.equal(config.isError, true);
  assert.match(textOf(config), /bad config/);
  assert.notEqual(later.isError, true);
});

test("started over stdio from an empty folder, it lists four tools and explain says no run yet", async () => {
  // Arrange: a child process of the entry point, rooted in an empty temp dir
  const dir = mkdtempSync(join(tmpdir(), "testorch-mcp-"));
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(repoRoot, "test-orchestrator/mcp.ts")],
    cwd: dir,
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    // Act
    await client.connect(transport);
    const { tools } = await client.listTools();
    const explained = await call(client, "explain", { failure_id: "f00000000" });
    // Assert
    assert.deepEqual(tools.map((t) => t.name).sort(), ["coverage_for", "explain", "flake_check", "test_changes"]);
    assert.match(textOf(explained), /no run yet/i);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
