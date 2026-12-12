import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackItem } from "../../shared/slack-drawer";
import { canSendWith, cardFromItem, sentText } from "./ask-sulti-card-model";

const item: SlackItem = { kind: "mention", channelId: "C1", channel: "#dev", from: "Ann Lee", summary: "Can you review?", ts: "1.0", needsReply: true, permalink: "https://x/p" };

test("cardFromItem carries sender, where line, summary and permalink", () => {
  assert.deepEqual(cardFromItem(item), { from: "Ann Lee", where: "Mentioned you in #dev", summary: "Can you review?", permalink: "https://x/p" });
});

test("only the latest card reaches Sulti, and with the card removed only the typed text is sent", () => {
  // The panel holds one card: Ask Sulti on a second item swaps it, × sets it to null.
  const second = cardFromItem({ ...item, from: "Bob", summary: "Ship it?", permalink: undefined });
  const replaced = sentText(second, "go");
  assert.ok(replaced.includes("Bob") && !replaced.includes("Ann Lee"));

  const removed: typeof second | null = null;
  assert.equal(sentText(removed, "go"), "go");
  assert.equal(canSendWith("", removed, false), false);
  assert.equal(canSendWith("", second, false), true);
});

test("sentText puts the card above the typed text, leaving out empty lines", () => {
  const card = cardFromItem({ ...item, permalink: undefined });
  assert.equal(sentText(card, "please draft"), "Slack item: Ann Lee, Mentioned you in #dev\nCan you review?\n\nplease draft");
  assert.equal(sentText(cardFromItem(item), ""), "Slack item: Ann Lee, Mentioned you in #dev\nCan you review?\nhttps://x/p");
});

test("sentText with no card is only the typed text", () => {
  assert.equal(sentText(null, "hello"), "hello");
});

test("canSendWith allows a card alone or text alone, never while busy or empty", () => {
  const card = cardFromItem(item);
  assert.equal(canSendWith("", card, false), true);
  assert.equal(canSendWith("hi", null, false), true);
  assert.equal(canSendWith("  ", null, false), false);
  assert.equal(canSendWith("hi", card, true), false);
});
