import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_CLI_IDS, cliArgs, parseCliModel } from "./agent-clis";

test("the table lists the four CLIs, matching the Paseo provider ids", () => {
  assert.deepEqual([...AGENT_CLI_IDS], ["claude", "codex", "cursor", "opencode"]);
});

test("cliArgs without a model: base args, permission mode, then the prompt last", () => {
  assert.deepEqual(cliArgs("claude", { prompt: "do it" }), ["-p", "--permission-mode", "bypassPermissions", "do it"]);
  assert.deepEqual(cliArgs("codex", { prompt: "do it" }), ["exec", "--full-auto", "do it"]);
  assert.deepEqual(cliArgs("cursor", { prompt: "do it" }), ["-p", "--force", "do it"]);
  assert.deepEqual(cliArgs("opencode", { prompt: "do it" }), ["run", "do it"]);
});

test("cliArgs with a model puts the model flag before the prompt", () => {
  assert.deepEqual(cliArgs("claude", { prompt: "p", model: "opus" }), ["-p", "--permission-mode", "bypassPermissions", "--model", "opus", "p"]);
  assert.deepEqual(cliArgs("codex", { prompt: "p", model: "gpt-5" }), ["exec", "--full-auto", "--model", "gpt-5", "p"]);
  assert.deepEqual(cliArgs("cursor", { prompt: "p", model: "composer-2.5" }), ["-p", "--force", "--model", "composer-2.5", "p"]);
  assert.deepEqual(cliArgs("opencode", { prompt: "p", model: "x/y" }), ["run", "--model", "x/y", "p"]);
});

test("claude resume: --session-id on the first run, --resume on a follow-up", () => {
  const first = cliArgs("claude", { prompt: "p", resumeId: "u-1" });
  assert.deepEqual(first, ["-p", "--permission-mode", "bypassPermissions", "--session-id", "u-1", "p"]);
  const next = cliArgs("claude", { prompt: "p", model: "opus", resumeId: "u-1", followUp: true });
  assert.deepEqual(next, ["-p", "--permission-mode", "bypassPermissions", "--model", "opus", "--resume", "u-1", "p"]);
});

test("CLIs without resume support ignore a resume id", () => {
  assert.deepEqual(cliArgs("codex", { prompt: "p", resumeId: "u-1", followUp: true }), ["exec", "--full-auto", "p"]);
});

test("each CLI runs its own command; cursor runs cursor-agent", () => {
  assert.equal(parseCliModel("cursor")?.command, "cursor-agent");
  assert.equal(parseCliModel("claude")?.command, "claude");
});

test("parseCliModel splits cli/model on the first slash; a bare id has no model; unknown returns null", () => {
  assert.deepEqual(parseCliModel("claude/opus"), { cli: "claude", command: "claude", model: "opus" });
  assert.deepEqual(parseCliModel("opencode/anthropic/sonnet"), { cli: "opencode", command: "opencode", model: "anthropic/sonnet" });
  assert.deepEqual(parseCliModel("codex"), { cli: "codex", command: "codex" });
  assert.equal(parseCliModel("gemini/pro"), null);
  assert.equal(parseCliModel(""), null);
});
