import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import { CHIPS, ago, rowText, repliesLabel, splitSections, AVATAR_COLORS, avatarColor, filterItems, initials, isHttps, markSeen, headerSubtitle, refreshLabel, rowMeta, isDarkSurface, countBlue, SLACK_BLUE, rowLinkLabel, unreadCount, whereLine, workspaceName } from "./slack-drawer-model";

const item = (kind: SlackItem["kind"]): SlackItem => ({ kind, channelId: "C", channel: "c", from: "A", summary: "s", ts: "1.0", needsReply: true });

test("ago gives short relative times", () => {
  assert.equal(ago("1000", 1000 * 1000 + 30_000), "now");
  assert.equal(ago("1000", (1000 + 7200) * 1000), "2h");
  assert.equal(ago("1000", (1000 + 3 * 86_400) * 1000), "3d");
});

const base = { items: [], fetchedAt: null, error: null, costUsd: null };
const withLink = (permalink: string | undefined, over: Partial<SlackItem> = {}): SlackItem => ({ ...item("dm"), permalink, ...over });

test("workspaceName is the subdomain of the first https slack.com permalink", () => {
  assert.equal(workspaceName([withLink("https://acme.slack.com/archives/C1/p1")]), "acme");
  assert.equal(workspaceName([withLink(undefined), withLink("https://other.example/x"), withLink("https://acme.slack.com/a"), withLink("https://beta.slack.com/a")]), "acme", "first match wins");
});

test("workspaceName is null for no items, non-slack hosts, non-https links, bare slack.com, nested hosts and app.slack.com", () => {
  for (const link of ["http://acme.slack.com/a", "https://slack.com/a", "https://acme.slack.com.evil.example/a", "https://a.b.slack.com/a", "https://app.slack.com/client/T1", "not a url", "javascript:alert(1)"]) {
    assert.equal(workspaceName([withLink(link)]), null, link);
  }
  assert.equal(workspaceName([]), null);
});

const ok = { ...base, status: "ok" as const, fetchedAt: "2026-01-01T00:00:00Z" };
const sub = (digest: Parameters<typeof headerSubtitle>[0], opts: { unreachable?: boolean; workspace?: string | null; refreshing?: boolean } = {}) =>
  headerSubtitle(digest, opts.unreachable ?? false, opts.workspace ?? null, opts.refreshing ?? false);

test("headerSubtitle: Connected with or without a workspace once a check is done", () => {
  assert.deepEqual(sub(ok, { workspace: "acme" }), { text: "Connected · acme", isError: false });
  assert.deepEqual(sub(ok), { text: "Connected", isError: false });
  assert.deepEqual(sub({ ...ok, status: "idle" }, { workspace: "acme" }), { text: "Connected · acme", isError: false });
  assert.deepEqual(sub({ ...base, status: "idle" }, { workspace: "acme" }), { text: "Not checked yet", isError: false });
});

test("headerSubtitle: running, error, paused", () => {
  assert.deepEqual(sub({ ...base, status: "running" }, { workspace: "acme" }), { text: "Checking Slack…", isError: false });
  assert.deepEqual(sub({ ...base, status: "error", error: "boom" }, { workspace: "acme" }), { text: "Last check failed: boom", isError: true });
  assert.deepEqual(sub({ ...base, status: "error" }), { text: "Last check failed: unknown error", isError: true });
  assert.deepEqual(sub({ ...base, status: "paused" }, { workspace: "acme" }), { text: "Paused outside work hours", isError: false });
});

test("headerSubtitle: no digest is Loading, or an error when Orchestrator cannot be reached", () => {
  assert.deepEqual(sub(null), { text: "Loading…", isError: false });
  assert.deepEqual(sub(null, { unreachable: true, workspace: "acme" }), { text: "Could not reach Orchestrator", isError: true });
});

test("headerSubtitle never says Connected when the last poll failed, even after a digest loaded", () => {
  for (const digest of [ok, { ...ok, status: "idle" as const }, { ...base, status: "paused" as const }]) {
    const out = sub(digest, { unreachable: true, workspace: "acme" });
    assert.deepEqual(out, { text: "Could not reach Orchestrator", isError: true });
  }
});

test("headerSubtitle reads Checking… while a refresh is in flight", () => {
  assert.deepEqual(sub(ok, { workspace: "acme", refreshing: true }), { text: "Checking…", isError: false });
  assert.deepEqual(sub(null, { refreshing: true }), { text: "Checking…", isError: false });
  assert.deepEqual(sub({ ...base, status: "error", error: "boom" }, { refreshing: true }), { text: "Checking…", isError: false });
});

test("refreshLabel carries the age of the last check", () => {
  const now = Date.parse("2026-01-01T00:02:00Z");
  assert.equal(refreshLabel({ ...base, status: "ok", fetchedAt: "2026-01-01T00:00:00Z" }, now), "Check Slack now. Checked 2m ago.");
  assert.equal(refreshLabel({ ...base, status: "ok", fetchedAt: "2026-01-01T00:01:50Z" }, now), "Check Slack now. Checked just now.");
  assert.equal(refreshLabel({ ...base, status: "idle" }, now), "Check Slack now. Not checked yet.");
  assert.equal(refreshLabel(null, now), "Check Slack now");
});

test("rowMeta: replies are blue in Needs your reply and muted in Recent; none for 0 or missing", () => {
  assert.deepEqual(rowMeta({ ...item("thread"), replies: 4 }, true), { replies: "4 replies", tone: "blue" });
  assert.deepEqual(rowMeta({ ...item("thread"), replies: 1 }, false), { replies: "1 reply", tone: "muted" });
  assert.deepEqual(rowMeta({ ...item("thread"), replies: 0 }, true), { replies: null, tone: "blue" });
  assert.deepEqual(rowMeta(item("thread"), false), { replies: null, tone: "muted" });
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

test("isDarkSurface: relative luminance below 0.5 is dark; anything it cannot parse is null", () => {
  for (const hex of ["#181B1A", "#14171C", "#000000", "#000", "#808080", "#181B1AFF"]) assert.equal(isDarkSurface(hex), true, hex);
  for (const hex of ["#FFFFFF", "#ffffff", "#fff", "#FAFAFA", "#E4E4E7"]) assert.equal(isDarkSurface(hex), false, hex);
  for (const bad of ["", "white", "var(--x)", "#GGGGGG", "#12345", "181B1A", "rgb(1,2)", "rgb(a, b, c)", "rgb(300, 0, 0)"]) assert.equal(isDarkSurface(bad), null, bad);
  for (const rgb of ["rgb(24, 27, 26)", "rgba(24,27,26,0.9)", "rgb(24 27 26 / 50%)", "RGB(0,0,0)"]) assert.equal(isDarkSurface(rgb), true, rgb);
  for (const rgb of ["rgb(255, 255, 255)", "rgba(250,250,250,1)"]) assert.equal(isDarkSurface(rgb), false, rgb);
});

/** WCAG contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("countBlue is #9CC3FF on a dark surface and #2F6FD6 on a light or unreadable one", () => {
  assert.equal(countBlue("#181B1A"), "#9CC3FF");
  assert.equal(countBlue("rgb(24, 27, 26)"), "#9CC3FF");
  assert.equal(countBlue("#ffffff"), "#2F6FD6");
  assert.equal(countBlue("not a colour"), "#2F6FD6");
  assert.equal(countBlue("var(--x)"), "#2F6FD6");
  assert.ok(contrast("#2F6FD6", "#FFFFFF") >= 4.5, String(contrast("#2F6FD6", "#FFFFFF")));
  assert.ok(contrast("#9CC3FF", "#181B1A") >= 4.5);
  // No single blue passes AA on both themes; the fallback is the one with the better worst case.
  assert.ok(contrast("#2F6FD6", "#181B1A") < 4.5);
  assert.equal(SLACK_BLUE, "#6EA8FE", "the dot stays the same on both themes");
});

test("rowLinkLabel starts with Unread for unread rows only", () => {
  const row = { ...item("dm"), from: "Ana Ruiz", summary: "Hello" };
  assert.equal(rowLinkLabel(row, true), "Unread. Open in Slack: Ana Ruiz, Direct message. Hello");
  assert.equal(rowLinkLabel(row, false), "Open in Slack: Ana Ruiz, Direct message. Hello");
});
