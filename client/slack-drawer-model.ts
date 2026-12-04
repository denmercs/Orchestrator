import type { Digest, ItemKind, SlackItem } from "../shared/slack-drawer";

/** "now", "5m", "3h", "2d" from a Slack ts (seconds with a fraction). */
export function ago(ts: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.floor(now / 1000 - Number(ts)));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function statusLine(digest: Digest, now: number = Date.now()): string {
  const checked = digest.fetchedAt
    ? `Checked ${ago(String(Date.parse(digest.fetchedAt) / 1000), now)} ago`.replace("now ago", "just now")
    : "Not checked yet";
  switch (digest.status) {
    case "running":
      return "Checking Slack…";
    case "error":
      return `Last check failed: ${digest.error ?? "unknown error"}`;
    case "paused":
      return `Paused outside work hours. ${checked}`;
    default:
      return checked;
  }
}

// Same key as `itemKey` in shared/slack-drawer.ts, inlined so this pure model needs no runtime import of the plugin package.
const keyOf = (item: Pick<SlackItem, "channelId" | "ts">): string => `${item.channelId}:${item.ts}`;

/** How many needsReply items have a key that is not in `seen`. Recent items never count. */
export function unreadCount(items: SlackItem[], seen: ReadonlySet<string>): number {
  return items.filter((item) => item.needsReply && !seen.has(keyOf(item))).length;
}

/** A new set holding `seen` plus every item's key. The input set is not changed. */
export function markSeen(seen: ReadonlySet<string>, items: SlackItem[]): Set<string> {
  return new Set([...seen, ...items.map(keyOf)]);
}

export const CHIPS = ["all", "dm", "threads", "mentions"] as const;
export type Chip = (typeof CHIPS)[number];

const CHIP_KINDS: Record<Chip, ItemKind[] | null> = {
  all: null,
  dm: ["dm"],
  threads: ["thread", "mention"],
  mentions: ["mention"],
};

/** Splits a list into the Needs your reply and Recent sections, keeping order. */
export function splitSections(items: SlackItem[]): { needsReply: SlackItem[]; recent: SlackItem[] } {
  return { needsReply: items.filter((item) => item.needsReply), recent: items.filter((item) => !item.needsReply) };
}

/** The row's text: the real preview when there is one, else the summary. */
export function rowText(item: SlackItem): string {
  return item.preview || item.summary;
}

/** "1 reply", "N replies", or null for 0 or a missing count. */
export function repliesLabel(item: SlackItem): string | null {
  if (!item.replies) return null;
  return item.replies === 1 ? "1 reply" : `${item.replies} replies`;
}

/** Keeps items matching the chip's kinds and a case-insensitive search over sender, channel and text. */
export function filterItems(items: SlackItem[], chip: Chip, query: string): SlackItem[] {
  const kinds = CHIP_KINDS[chip];
  const needle = query.trim().toLowerCase();
  return items.filter(
    (item) =>
      (!kinds || kinds.includes(item.kind)) &&
      (!needle || [item.from, item.channel, item.summary, item.preview ?? ""].some((field) => field.toLowerCase().includes(needle))),
  );
}

/** First letters of the first two words, uppercased; one word gives its first two letters; no letters gives "?". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const text = words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return text ? text.toUpperCase() : "?";
}

export const AVATAR_COLORS = ["#3B4A6B", "#3F535E", "#3F5E4C", "#5E523F", "#5A3F5E", "#4F3F5E"];

/** A stable palette colour for a name. */
export function avatarColor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/** The line under a row's name: where the message came from. */
export function whereLine(item: SlackItem): string {
  const channel = item.channel.replace(/^#/, "");
  if (item.kind === "dm") return "Direct message";
  return item.kind === "mention" ? `Mentioned you in #${channel}` : `Thread in #${channel}`;
}

/** True for an https link. Slack output carries the permalink, so it is checked before the app opens it. */
export function isHttps(link: string): boolean {
  try {
    return new URL(link).protocol === "https:";
  } catch {
    return false;
  }
}
