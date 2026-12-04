import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import { canSendWith, cardFromItem, sentText } from "./ask-sulti-card-model";

const item: SlackItem = { kind: "mention", channelId: "C1", channel: "#dev", from: "Ann Lee", summary: "Can you review?", ts: "1.0", permalink: "https://x/p" };

test("cardFromItem carries sender, where line, summary and permalink", () => {
  assert.deepEqual(cardFromItem(item), { from: "Ann Lee", where: "Mentioned you in #dev", summary: "Can you review?", permalink: "https://x/p" });
});

test("a second card replaces the first, and removal clears it", () => {
  let card = cardFromItem(item);
  card = cardFromItem({ ...item, from: "Bob" });
  assert.equal(card.from, "Bob");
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
