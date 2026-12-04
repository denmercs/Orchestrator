import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyState, EMPTY_CHAT, nextReading, roleLabel } from "./sulti-panel-model";

// Before the first read there is nothing to show; the panel must say it is loading.
test("bodyState is loading before the first read has come back", () => {
  assert.deepEqual(bodyState(null), { kind: "loading" });
});

// Read errors show inline (the story's rule) when there is nothing earlier to keep on screen.
test("bodyState shows the read error inline", () => {
  assert.deepEqual(bodyState({ sultiId: null, messages: [], error: "Paseo is not answering" }), {
    kind: "error",
    text: "Paseo is not answering",
  });
});

// A fresh Sulti with no turns shows the empty note.
test("bodyState says there are no messages yet when the conversation is empty", () => {
  assert.deepEqual(bodyState({ sultiId: "s-1", messages: [], error: null }), { kind: "empty", text: EMPTY_CHAT });
  assert.equal(EMPTY_CHAT, "No messages with Sulti yet");
});

// Order is the contract: the panel renders oldest first, so the model must not reorder.
test("bodyState hands the messages through in order", () => {
  const messages = [
    { role: "user" as const, text: "status?" },
    { role: "assistant" as const, text: "Two running." },
  ];
  assert.deepEqual(bodyState({ sultiId: "s-1", messages, error: null }), { kind: "messages", messages, error: null });
});

// Labels are what the user reads to tell speakers apart.
test("roleLabel names each speaker", () => {
  assert.equal(roleLabel("user"), "You");
  assert.equal(roleLabel("assistant"), "Sulti");
  assert.equal(roleLabel("system"), "Factory");
});

// A transient read failure after a good read must not wipe the conversation: keep the messages and show the error above.
test("bodyState keeps the earlier messages and carries the error when a read fails after a good one", () => {
  const messages = [{ role: "user" as const, text: "status?" }];
  assert.deepEqual(bodyState({ sultiId: "s-1", messages, error: "Paseo is not answering" }), {
    kind: "messages",
    messages,
    error: "Paseo is not answering",
  });
});

// With no messages the error is the whole body, and a healthy read carries no error.
test("bodyState messages carry no error on a healthy read", () => {
  const messages = [{ role: "user" as const, text: "hi" }];
  assert.equal((bodyState({ sultiId: "s-1", messages, error: null }) as { error?: string | null }).error ?? null, null);
});

// Arrange: a good read, then a read the server reports as failed (it returns an error with no messages, it does not throw).
// Assert: the conversation stays and the new error shows above it; a first-ever failure and a good read pass through.
test("nextReading keeps the earlier messages when a later read fails", () => {
  const messages = [{ role: "user" as const, text: "status?" }];
  const good = { sultiId: "s-1", messages, error: null };
  const failed = { sultiId: null, messages: [], error: "Paseo is not answering" };
  assert.deepEqual(nextReading(good, failed), { sultiId: "s-1", messages, error: "Paseo is not answering" });
  assert.deepEqual(nextReading(null, failed), failed);
  const fresh = { sultiId: "s-1", messages: [], error: null };
  assert.deepEqual(nextReading(good, fresh), fresh);
});
