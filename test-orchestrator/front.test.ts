import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runCli } from "./cli.ts";
import { commandList, commands, parseArgs } from "./front.ts";
import { orchestrator } from "./fixtures/replay.ts";
import { createMcpServer } from "./mcp.ts";

// Parse argv for a command (by table name) and return the input, failing the test on a validation error.
function input(name: keyof typeof commands, argv: string[]): unknown {
  const parsed = parseArgs(commands[name], argv);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.message);
  return parsed.input;
}

// Parse argv that must be rejected and return the message.
function rejected(name: keyof typeof commands, argv: string[]): string {
  const parsed = parseArgs(commands[name], argv);
  assert.ok(!parsed.ok, "expected a validation failure");
  return parsed.message;
}

test("the table has the four commands with their CLI subcommands", () => {
  // Assert: one entry per tool, each reachable by its subcommand.
  assert.deepEqual(Object.keys(commands), ["test_changes", "explain", "flake_check", "coverage_for"]);
  assert.deepEqual(Object.values(commands).map((c) => c.cli), ["test", "explain", "flake-check", "coverage"]);
});

test("parseArgs turns positionals and --kebab flags into each command's input, in both flag forms", () => {
  // Act + Assert: flags as `--name value` and `--name=value`, kebab becomes the snake input name.
  assert.deepEqual(input("test_changes", []), {});
  assert.deepEqual(input("test_changes", ["--seed", "7", "--base", "main", "--scope=unit", "--platforms", "web", "--token-budget=500"]), {
    seed: 7,
    base: "main",
    scope: "unit",
    platforms: ["web"],
    token_budget: 500,
  });
  assert.deepEqual(input("test_changes", ["--seed=7"]), { seed: 7 });
  // Assert: positionals fill the named inputs in order.
  assert.deepEqual(input("explain", ["abc123"]), { failure_id: "abc123" });
  assert.deepEqual(input("flake_check", ["cart.spec.js > a test", "--runs", "2"]), { test_id: "cart.spec.js > a test", runs: 2 });
  assert.deepEqual(input("flake_check", ["t"]), { test_id: "t" });
  assert.deepEqual(input("coverage_for", ["cart.js"]), { file: "cart.js" });
  assert.deepEqual(input("coverage_for", ["cart.js", "applyDiscount"]), { file: "cart.js", symbol: "applyDiscount" });
});

test("--platforms accepts all five platform values and passes the chosen ones into the input", () => {
  // Act + Assert: every value parses, and a comma list reaches the input in order.
  for (const platform of ["web", "ios", "android", "android-tv", "tvos"]) {
    assert.deepEqual(input("test_changes", ["--platforms", platform]), { platforms: [platform] });
  }
  assert.deepEqual(input("test_changes", ["--platforms", "ios,android"]), { platforms: ["ios", "android"] });
});

test("parseArgs rejects bad input with a message naming the problem", () => {
  // Act + Assert: each bad input fails, and the message points at the field.
  assert.match(rejected("explain", []), /failure_id/);
  assert.match(rejected("flake_check", ["t", "--runs", "x"]), /runs/);
  assert.match(rejected("test_changes", ["--scope", "bogus"]), /scope/);
  assert.match(rejected("test_changes", ["--platforms", "mac"]), /platforms.*expected one of web, ios, android, android-tv, tvos/);
  assert.match(rejected("test_changes", ["--seed", "x"]), /seed/);
  assert.match(rejected("test_changes", ["--seed"]), /seed/);
  assert.match(rejected("test_changes", ["--nope"]), /--nope/);
  assert.match(rejected("explain", ["a", "b"]), /unexpected/i);
});

test("the input schema rejects wrong types the way an MCP client would send them", () => {
  // Assert: strings where numbers belong fail; the right types pass.
  assert.ok(!commands.flake_check.schema.safeParse({ test_id: "t", runs: "2" }).success);
  assert.ok(!commands.test_changes.schema.safeParse({ platforms: ["mac"] }).success);
  assert.ok(commands.flake_check.schema.safeParse({ test_id: "t", runs: 2 }).success);
});

test("every command gives the same text and error status from the CLI as from MCP, for the same input and replay", async () => {
  // Arrange: one orchestrator per adapter over the same replay, and an MCP client on the second.
  const viaCli = orchestrator();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(orchestrator()).connect(serverSide);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientSide);
  const failureId = (await orchestrator().testChanges()).failures[0].id;
  // Each command's CLI argv and the MCP input that mean the same call, in an order where earlier runs feed later ones.
  const cases: Record<string, { argv: string[]; input: Record<string, unknown>; badArgv: string[]; badInput: Record<string, unknown> }> = {
    test_changes: { argv: ["--seed", "7"], input: { seed: 7 }, badArgv: ["--scope", "bogus"], badInput: { scope: "bogus" } },
    explain: { argv: [failureId], input: { failure_id: failureId }, badArgv: [], badInput: {} },
    flake_check: { argv: [failureId, "--runs", "2"], input: { test_id: failureId, runs: 2 }, badArgv: [failureId, "--runs", "x"], badInput: { test_id: failureId, runs: "x" } },
    coverage_for: { argv: ["cart.js"], input: { file: "cart.js" }, badArgv: [], badInput: {} },
  };
  const textOf = (result: unknown) => (result as { content: { text: string }[] }).content.map((c) => c.text).join("");
  assert.deepEqual(Object.keys(cases), commandList.map((c) => c.name), "a case for every command in the table");

  for (const command of commandList) {
    const { argv, input, badArgv, badInput } = cases[command.name];
    // Act: the same call through both adapters.
    const out: string[] = [];
    const code = await runCli([command.cli, ...argv], { orchestrator: viaCli, write: (t) => out.push(t) });
    const tool = await client.callTool({ name: command.name, arguments: input });
    // Assert: same text, and the answer is not an error for either.
    assert.equal(textOf(tool).trimEnd(), out.join("").trimEnd(), command.name);
    assert.notEqual(tool.isError, true, command.name);
    assert.ok(code === 0 || code === 1, `${command.name} exit ${code}`);

    // Act: bad input through both.
    const badCode = await runCli([command.cli, ...badArgv], { orchestrator: viaCli, write: () => {} });
    const badTool = await client.callTool({ name: command.name, arguments: badInput });
    // Assert: CLI exit code 2 exactly when MCP reports an error.
    assert.equal(badCode, 2, command.name);
    assert.equal(badTool.isError, true, command.name);
  }
});
