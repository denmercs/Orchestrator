import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextStatus } from "../../shared/context";
import type { ContextReading } from "../../shared/context-meter";
import {
  applyRewrite,
  bodyState,
  contextPill,
  editText,
  EMPTY_CHAT,
  IDLE_REPHRASE,
  nextReading,
  rephraseFailed,
  rephraseA11y,
  rephrasePill,
  slackPill,
  roleLabel,
  startRephrase,
  undoRephrase,
} from "./sulti-panel-model";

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

// --- Rephrase with Undo ---

// Arrange: typed text. Act: press Rephrase, then the rewrite arrives with the text untouched. Assert: the box now holds the rewrite and the pill offers Undo.
test("a rewrite replaces the text and the pill turns into Undo", () => {
  const busy = startRephrase("status of the thing??", 1);
  assert.equal(rephrasePill(busy, "status of the thing??").label, "Tightening…");
  const done = applyRewrite(busy, "status of the thing??", "What is the status of the thing?", 1);
  assert.equal(done.text, "What is the status of the thing?");
  assert.deepEqual(rephrasePill(done.state, done.text), { label: "↶ Undo", disabled: false });
});

// Undo must hand back the exact original, whitespace included, and return the pill to Tighten.
test("Undo restores the exact original text", () => {
  const original = "  teh status?\n";
  const done = applyRewrite(startRephrase(original, 1), original, "The status?", 1);
  const undone = undoRephrase(done.state, done.text);
  assert.equal(undone.text, original);
  assert.deepEqual(rephrasePill(undone.state, undone.text), { label: "✎ Tighten", disabled: false });
});

// Editing the rewrite makes Undo stale, so the pill goes back to Tighten; re-typing the identical rewrite keeps Undo.
test("an edit that differs from the rewrite returns the pill to Tighten", () => {
  const done = applyRewrite(startRephrase("a", 1), "a", "A.", 1);
  assert.deepEqual(editText(done.state, "A.!"), IDLE_REPHRASE);
  assert.deepEqual(editText(done.state, "A."), done.state);
});

// Nothing to rephrase: the pill is disabled for empty or blank text, and while a rewrite is running.
test("the Rephrase pill is disabled for blank text and while busy", () => {
  assert.deepEqual(rephrasePill(IDLE_REPHRASE, ""), { label: "✎ Tighten", disabled: true });
  assert.equal(rephrasePill(IDLE_REPHRASE, "   ").disabled, true);
  assert.equal(rephrasePill(IDLE_REPHRASE, "hi").disabled, false);
  assert.equal(rephrasePill(startRephrase("hi", 1), "hi").disabled, true);
});

// The box stays editable while Haiku runs; a rewrite of text the user has since changed must not overwrite their edit.
test("a rewrite for text that was edited while it ran is dropped", () => {
  const busy = startRephrase("first draft", 1);
  const stale = applyRewrite(busy, "first draft, and more", "First draft.", 1);
  assert.equal(stale.text, "first draft, and more");
  assert.deepEqual(stale.state, IDLE_REPHRASE);
});

// Rephrase A, Send, then Rephrase B with the same-looking box: A's late reply must not land on B's run.
test("a reply from an earlier run is dropped", () => {
  const second = startRephrase("same text", 2);
  const late = applyRewrite(second, "same text", "Rewrite from run one.", 1);
  assert.equal(late.text, "same text");
  assert.deepEqual(late.state, second);
  const fresh = applyRewrite(second, "same text", "Rewrite from run two.", 2);
  assert.equal(fresh.text, "Rewrite from run two.");
});

test("a late reply from an earlier run leaves a newer rewrite and its Undo alone", () => {
  const done = applyRewrite(startRephrase("draft B", 2), "draft B", "Draft B.", 2);
  const late = applyRewrite(done.state, "Draft B.", "Rewrite from run one.", 1);
  assert.equal(late.text, "Draft B.");
  assert.deepEqual(late.state, done.state);
  assert.equal(undoRephrase(late.state, late.text).text, "draft B");
});

// A failed rewrite leaves the text alone and lets the user try again.
test("a failed rephrase returns to idle without touching the text", () => {
  assert.deepEqual(rephraseFailed(startRephrase("hi", 1)), IDLE_REPHRASE);
  assert.equal(rephrasePill(rephraseFailed(startRephrase("hi", 1)), "hi").disabled, false);
});

// --- Context pill ---
function ctx(reading: Partial<ContextReading>, extra: Partial<ContextStatus> = {}): ContextStatus {
  return {
    agentId: "sulti-1",
    reading: { used: 182_400, max: 200_000, level: "amber", capability: "full", strategy: "native", ...reading },
    warned: [],
    mode: "normal",
    red: 150_000,
    auto: true,
    ...extra,
  };
}

// The panel's pill reads "used / max" (the view adds the dot) and carries the meter's tone so the dot can be coloured.
test("contextPill shows used over max with the tone", () => {
  assert.deepEqual(contextPill(ctx({})), { text: "182k / 200k", tone: "amber" });
});

// With no known window there is nothing to divide by.
test("contextPill drops the max when it is unknown", () => {
  assert.equal(contextPill(ctx({ max: null })).text, "182k");
});

// No status yet, or a session that reports no usage, reads unknown.
test("contextPill says unknown without a reading", () => {
  assert.deepEqual(contextPill(null), { text: "unknown", tone: "unknown" });
  assert.deepEqual(contextPill(ctx({ used: null, max: null, level: "unknown" })), { text: "unknown", tone: "unknown" });
});

// Before the first user message Paseo reports no usage; that is "0", not "unknown".
test("contextPill shows 0 for a session that has not started and has no usage", () => {
  const empty = { used: null, max: null, level: "unknown" as const };
  assert.deepEqual(contextPill(ctx(empty, { started: false })), { text: "0", tone: "ok" });
  assert.deepEqual(contextPill(ctx({ ...empty, max: 200_000 }, { started: false })), { text: "0 / 200k", tone: "ok" });
});

// A started session with no usage (or one whose start is unknown) stays unknown; a real reading is untouched.
test("contextPill keeps unknown for a started or unknown-start session, and real readings win", () => {
  const empty = { used: null, max: null, level: "unknown" as const };
  assert.deepEqual(contextPill(ctx(empty, { started: true })), { text: "unknown", tone: "unknown" });
  assert.deepEqual(contextPill(ctx(empty)), { text: "unknown", tone: "unknown" });
  assert.deepEqual(contextPill(ctx({}, { started: false })), { text: "182k / 200k", tone: "amber" });
});

// What a screen reader says: the noun is the thing being tightened, and Undo names the action it reverses.
test("rephraseA11y names the action, the noun and Undo", () => {
  assert.equal(rephraseA11y(IDLE_REPHRASE, "message"), "Tighten message");
  assert.equal(rephraseA11y(IDLE_REPHRASE, "reply"), "Tighten reply");
  assert.equal(rephraseA11y(startRephrase("hi", 1), "reply"), "Tighten reply");
  const done = applyRewrite(startRephrase("hi", 1), "hi", "Hi.", 1);
  assert.equal(rephraseA11y(done.state, "message"), "Undo tightening");
});

// The Slack pill shows an icon, so the text is just the count and the chevron; the label says the rest.
test("slackPill gives the count with a chevron and a label with the unread count", () => {
  assert.deepEqual(slackPill(3, false), { text: "3 ▾", label: "Slack, 3 unread" });
  assert.deepEqual(slackPill(0, true), { text: "0 ▴", label: "Slack, 0 unread" });
});
