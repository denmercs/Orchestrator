import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeCli, type RunCli } from "./claude-cli";
import { createRephrase, rephrasePrompt, REPHRASE_SYSTEM, REPHRASE_TIMEOUT_MS } from "./rephrase";

// A fake `claude` CLI: records the args and the stdin prompt, replies with the JSON envelope the real one prints.
function fakeCli(result: string) {
  const calls: { args: string[]; input: string }[] = [];
  const run: RunCli = async (args, input) => {
    calls.push({ args, input });
    return JSON.stringify({ result, total_cost_usd: 0.001 });
  };
  return { calls, rephrase: createRephrase(claudeCli(run)) };
}

// The rewrite must run with Haiku and no tools or MCP at all, so Slack can never load from a Rephrase click.
test("rephrase runs Haiku with no tools, no allowed tools and no MCP", async () => {
  const { calls, rephrase } = fakeCli("What is the status?");
  assert.equal(await rephrase({ text: "status??" }), "What is the status?");
  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.equal(args[args.indexOf("--model") + 1], "claude-haiku-4-5");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--allowedTools"));
  assert.ok(!args.join(" ").includes("mcp__"));
});

// The prompt carries the user's text; the message being answered goes in as background that must not be rewritten.
test("the prompt holds the text, and the context marked not to rewrite", async () => {
  const { calls, rephrase } = fakeCli("ok");
  await rephrase({ text: "reply yes pls", context: "Alex asks: can we ship Friday?" });
  const input = calls[0].input;
  assert.ok(input.includes("reply yes pls"));
  assert.ok(input.includes("Alex asks: can we ship Friday?"));
  assert.match(input, /do not rewrite/i);
  assert.ok(!rephrasePrompt("only text").includes("do not rewrite"));
  assert.match(REPHRASE_SYSTEM, /only the rewritten message/i);
  assert.equal(REPHRASE_TIMEOUT_MS, 30_000);
});

// The reply is the rewrite as plain text, trimmed.
test("the rewrite is trimmed", async () => {
  const { rephrase } = fakeCli("  Hello there.\n");
  assert.equal(await rephrase({ text: "hi" }), "Hello there.");
});

// Blank input is refused before any model call is made.
test("blank text is rejected without calling the CLI", async () => {
  const { calls, rephrase } = fakeCli("x");
  await assert.rejects(rephrase({ text: "  \n" }), /nothing to tighten/i);
  assert.equal(calls.length, 0);
});

// An empty reply is a failure, so the panel keeps the user's text and toasts.
test("an empty reply is rejected", async () => {
  const { calls, rephrase } = fakeCli("   ");
  await assert.rejects(rephrase({ text: "hi" }), /empty/i);
  assert.equal(calls.length, 1);
});

// Rephrase must stay in the writer's voice: a terse note must not come back formal.
test("the system prompt asks to keep the writer's voice and tone", () => {
  assert.match(REPHRASE_SYSTEM, /keeping the writer's voice and tone/);
  assert.doesNotMatch(REPHRASE_SYSTEM, /polite/);
});
