import assert from "node:assert/strict";
import { test } from "node:test";
import { modelFamily, modelOf } from "./agent-profiles";

const family = (provider: string) => modelFamily({ provider });

test("claude models are the claude family", () => {
  assert.equal(family("claude/claude-opus-5-5"), "claude");
  assert.equal(family("cursor/claude-opus-5-5"), "claude");
});

test("openai models: gpt-* and o<n>-* are the openai family", () => {
  assert.equal(family("cursor/gpt-5"), "openai");
  assert.equal(family("codex/o3-mini"), "openai");
});

test("grok models are xai, gemini models are google", () => {
  assert.equal(family("cursor/grok-4.7"), "xai");
  assert.equal(family("cursor/gemini-3-pro"), "google");
});

test("no model or an unknown model falls back to the provider part", () => {
  assert.equal(family("claude"), "claude");
  assert.equal(family("cursor"), "cursor");
  assert.equal(family("cursor/mystery-1"), "cursor");
});

test("modelOf is the part after the slash, or null without one", () => {
  assert.equal(modelOf({ provider: "cursor/grok-4.7" }), "grok-4.7");
  assert.equal(modelOf({ provider: "claude" }), null);
});
