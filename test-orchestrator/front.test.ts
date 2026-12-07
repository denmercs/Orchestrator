import assert from "node:assert/strict";
import { test } from "node:test";
import { commands, parseArgs } from "./front.ts";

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

test("parseArgs rejects bad input with a message naming the problem", () => {
  // Act + Assert: each bad input fails, and the message points at the field.
  assert.match(rejected("explain", []), /failure_id/);
  assert.match(rejected("flake_check", ["t", "--runs", "x"]), /runs/);
  assert.match(rejected("test_changes", ["--scope", "bogus"]), /scope/);
  assert.match(rejected("test_changes", ["--platforms", "ios"]), /platforms/);
  assert.match(rejected("test_changes", ["--seed", "x"]), /seed/);
  assert.match(rejected("test_changes", ["--seed"]), /seed/);
  assert.match(rejected("test_changes", ["--nope"]), /--nope/);
  assert.match(rejected("explain", ["a", "b"]), /unexpected/i);
});

test("the input schema rejects wrong types the way an MCP client would send them", () => {
  // Assert: strings where numbers belong fail; the right types pass.
  assert.ok(!commands.flake_check.schema.safeParse({ test_id: "t", runs: "2" }).success);
  assert.ok(!commands.test_changes.schema.safeParse({ platforms: ["android"] }).success);
  assert.ok(commands.flake_check.schema.safeParse({ test_id: "t", runs: 2 }).success);
});
