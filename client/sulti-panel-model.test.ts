import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyState, EMPTY_CHAT, roleLabel } from "./sulti-panel-model";

test("bodyState is loading before the first read has come back", () => {
  assert.deepEqual(bodyState(null), { kind: "loading" });
});

test("bodyState shows the read error inline", () => {
  assert.deepEqual(bodyState({ sultiId: null, messages: [], error: "Paseo is not answering" }), {
    kind: "error",
    text: "Paseo is not answering",
  });
});

test("bodyState says there are no messages yet when the conversation is empty", () => {
  assert.deepEqual(bodyState({ sultiId: "s-1", messages: [], error: null }), { kind: "empty", text: EMPTY_CHAT });
  assert.equal(EMPTY_CHAT, "No messages with Sulti yet");
});

test("bodyState hands the messages through in order", () => {
  const messages = [
    { role: "user" as const, text: "status?" },
    { role: "assistant" as const, text: "Two running." },
  ];
  assert.deepEqual(bodyState({ sultiId: "s-1", messages, error: null }), { kind: "messages", messages });
});

test("roleLabel names each speaker", () => {
  assert.equal(roleLabel("user"), "You");
  assert.equal(roleLabel("assistant"), "Sulti");
  assert.equal(roleLabel("system"), "Factory");
});
