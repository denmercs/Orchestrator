import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import { CHIPS, ago, rowText, repliesLabel, splitSections, AVATAR_COLORS, avatarColor, filterItems, initials, isHttps, markSeen, statusLine, unreadCount, whereLine } from "./slack-drawer-model";

const item = (kind: SlackItem["kind"]): SlackItem => ({ kind, channelId: "C", channel: "c", from: "A", summary: "s", ts: "1.0", needsReply: true });

test("ago gives short relative times", () => {
  assert.equal(ago("1000", 1000 * 1000 + 30_000), "now");
  assert.equal(ago("1000", (1000 + 7200) * 1000), "2h");
  assert.equal(ago("1000", (1000 + 3 * 86_400) * 1000), "3d");
});

test("statusLine explains errors, running and pauses", () => {
  const base = { items: [], fetchedAt: null, error: null, costUsd: null };
  assert.match(statusLine({ ...base, status: "error", error: "boom" }), /boom/);
  assert.equal(statusLine({ ...base, status: "running" }), "Checking Slack…");
  assert.match(statusLine({ ...base, status: "paused" }), /work hours/);
  assert.equal(statusLine({ ...base, status: "idle" }), "Not checked yet");
});

const at = (ts: string): SlackItem => ({ ...item("dm"), ts });

test("unreadCount counts only items whose key is not in seen", () => {
  // Arrange: two items, one already seen
  const items = [at("1.0"), at("2.0"), at("3.0")];
  const seen = new Set(["C:1.0"]);
  // Act + Assert
  assert.equal(unreadCount(items, seen), 2);
  assert.equal(unreadCount(items, new Set()), 3);
  assert.equal(unreadCount([], seen), 0);
});

test("markSeen returns the union of seen and item keys without changing its input", () => {
  const items = [at("1.0"), at("2.0")];
  const seen = new Set(["old:1"]);
  const next = markSeen(seen, items);
  assert.deepEqual([...next].sort(), ["C:1.0", "C:2.0", "old:1"]);
  assert.deepEqual([...seen], ["old:1"]);
  assert.notEqual(next, seen);
});

const mk = (kind: SlackItem["kind"], from: string, channel: string, summary: string): SlackItem => ({
  kind,
  channelId: "C",
  channel,
  from,
  summary,
  ts: "1.0",
  needsReply: true,
});
const sample = [
  mk("dm", "Ana Lopez", "dm-ana", "Can you review the deck?"),
  mk("mention", "Bo Chen", "eng-web", "ping about release"),
  mk("thread", "Cy Park", "design", "thread on Colors"),
];
const froms = (items: SlackItem[]) => items.map((i) => i.from);

test("CHIPS lists All, DMs, Threads and Mentions", () => {
  assert.deepEqual(CHIPS, ["all", "dm", "threads", "mentions"]);
});

test("each chip keeps its kinds; Threads includes mentions", () => {
  assert.deepEqual(froms(filterItems(sample, "all", "")), ["Ana Lopez", "Bo Chen", "Cy Park"]);
  assert.deepEqual(froms(filterItems(sample, "dm", "")), ["Ana Lopez"]);
  assert.deepEqual(froms(filterItems(sample, "threads", "")), ["Bo Chen", "Cy Park"]);
  assert.deepEqual(froms(filterItems(sample, "mentions", "")), ["Bo Chen"]);
});

test("search matches sender, channel and text, case-insensitively, trimmed", () => {
  assert.deepEqual(froms(filterItems(sample, "all", "  ANA ")), ["Ana Lopez"]);
  assert.deepEqual(froms(filterItems(sample, "all", "eng-web")), ["Bo Chen"]);
  assert.deepEqual(froms(filterItems(sample, "all", "colors")), ["Cy Park"]);
  assert.deepEqual(filterItems(sample, "all", "nomatch"), []);
});

test("chip and search apply together", () => {
  assert.deepEqual(froms(filterItems(sample, "threads", "colors")), ["Cy Park"]);
  assert.deepEqual(filterItems(sample, "dm", "colors"), []);
});

test("initials: two words, one word, and empty", () => {
  assert.equal(initials("ada lovelace byron"), "AL");
  assert.equal(initials("Grace"), "GR");
  assert.equal(initials("  "), "?");
  assert.equal(initials(""), "?");
});

test("avatarColor is stable per name and always from the palette", () => {
  assert.equal(avatarColor("Ada Lovelace"), avatarColor("Ada Lovelace"));
  for (const name of ["", "A", "Ada", "Grace Hopper", "x".repeat(50)]) {
    assert.ok(AVATAR_COLORS.includes(avatarColor(name)));
  }
  assert.equal(new Set(["Ada", "Bob", "Cy", "Di", "Ed", "Flo", "Gus", "Hal"].map(avatarColor)).size > 1, true);
});

test("whereLine says where each kind came from, without doubling the #", () => {
  const at = (kind: SlackItem["kind"], channel: string): SlackItem => ({ ...item(kind), channel });
  assert.equal(whereLine(at("dm", "ignored")), "Direct message");
  assert.equal(whereLine(at("mention", "dev")), "Mentioned you in #dev");
  assert.equal(whereLine(at("thread", "dev")), "Thread in #dev");
  assert.equal(whereLine(at("thread", "#dev")), "Thread in #dev");
});

test("splitSections separates needsReply from Recent, keeping order", () => {
  const a = { ...at("3.0"), needsReply: true };
  const b = { ...at("2.0"), needsReply: false };
  const c = { ...at("1.0"), needsReply: true };
  const { needsReply, recent } = splitSections([a, b, c]);
  assert.deepEqual(needsReply, [a, c]);
  assert.deepEqual(recent, [b]);
});

test("rowText prefers the preview and falls back to the summary", () => {
  assert.equal(rowText({ ...at("1.0"), summary: "sum", preview: "real text" }), "real text");
  assert.equal(rowText({ ...at("1.0"), summary: "sum" }), "sum");
  assert.equal(rowText({ ...at("1.0"), summary: "sum", preview: "" }), "sum");
});

test("repliesLabel hides 0 and missing, and pluralises", () => {
  assert.equal(repliesLabel({ ...at("1.0") }), null);
  assert.equal(repliesLabel({ ...at("1.0"), replies: 0 }), null);
  assert.equal(repliesLabel({ ...at("1.0"), replies: 1 }), "1 reply");
  assert.equal(repliesLabel({ ...at("1.0"), replies: 4 }), "4 replies");
});

test("search also matches the preview", () => {
  const items = [{ ...mk("dm", "Zed", "dm-z", "plain"), preview: "Lunch at NOON?" }];
  assert.deepEqual(froms(filterItems(items, "all", "noon")), ["Zed"]);
});

test("unreadCount ignores Recent items", () => {
  const items = [at("1.0"), { ...at("2.0"), needsReply: false }];
  assert.equal(unreadCount(items, new Set()), 1);
});

test("isHttps accepts https links only", () => {
  assert.equal(isHttps("https://slack.example/archives/C1/p1"), true);
  for (const link of ["http://slack.example/p1", "javascript:alert(1)", "file:///etc/passwd", "not a url", ""]) {
    assert.equal(isHttps(link), false, link);
  }
});
