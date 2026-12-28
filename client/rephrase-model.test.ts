import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRewrite, editText, IDLE_REPHRASE, rephraseA11y, rephraseFailed, rephrasePill, startRephrase, undoRephrase } from "./rephrase-model";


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

// What a screen reader says: the noun is the thing being tightened, and Undo names the action it reverses.
test("rephraseA11y names the action, the noun and Undo", () => {
  assert.equal(rephraseA11y(IDLE_REPHRASE, "message"), "Tighten message");
  assert.equal(rephraseA11y(IDLE_REPHRASE, "reply"), "Tighten reply");
  assert.equal(rephraseA11y(startRephrase("hi", 1), "reply"), "Tighten reply");
  const done = applyRewrite(startRephrase("hi", 1), "hi", "Hi.", 1);
  assert.equal(rephraseA11y(done.state, "message"), "Undo tightening");
});

