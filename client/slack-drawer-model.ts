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

/** How long ago the last check finished, as a sentence. */
function checkedText(digest: Digest, now: number): string {
  return digest.fetchedAt ? `Checked ${ago(String(Date.parse(digest.fetchedAt) / 1000), now)} ago`.replace("now ago", "just now") : "Not checked yet";
}

/**
 * The workspace name: the subdomain of the first https permalink on `<name>.slack.com`, else null. Nothing new comes from the server,
 * so a workspace on a custom domain has no name. `app` is Slack's web client, not a workspace.
 */
export function workspaceName(items: readonly SlackItem[]): string | null {
  for (const item of items) {
    if (!item.permalink || !isHttps(item.permalink)) continue;
    const host = new URL(item.permalink).hostname;
    const name = host.endsWith(".slack.com") ? host.slice(0, -".slack.com".length) : "";
    if (name && name !== "app" && !name.includes(".")) return name;
  }
  return null;
}

/**
 * The line under "Slack". A failed poll (`unreachable`) is an error even after a digest loaded, so it never reads Connected;
 * a refresh in flight reads Checking…. The last-check age lives in refreshLabel.
 */
export function headerSubtitle(digest: Digest | null, unreachable: boolean, workspace: string | null, refreshing: boolean = false): { text: string; isError: boolean } {
  if (refreshing) return { text: "Checking…", isError: false };
  if (unreachable) return { text: "Could not reach Orchestrator", isError: true };
  if (!digest) return { text: "Loading…", isError: false };
  switch (digest.status) {
    case "running":
      return { text: "Checking Slack…", isError: false };
    case "error":
      return { text: `Last check failed: ${digest.error ?? "unknown error"}`, isError: true };
    case "paused":
      return { text: "Paused outside work hours", isError: false };
    default:
      if (!digest.fetchedAt) return { text: "Not checked yet", isError: false };
      return { text: workspace ? `Connected · ${workspace}` : "Connected", isError: false };
  }
}

/** The Refresh button's accessibility label: the action, then how old the last check is. */
export function refreshLabel(digest: Digest | null, now: number = Date.now()): string {
  return digest ? `Check Slack now. ${checkedText(digest, now)}.` : "Check Slack now";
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

/** The row's reply count, and its colour: blue in Needs your reply, muted in Recent. */
export function rowMeta(item: SlackItem, needsReply: boolean): { replies: string | null; tone: "blue" | "muted" } {
  return { replies: repliesLabel(item), tone: needsReply ? "blue" : "muted" };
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

/** Slack blue for the unread dot, on both themes. The theme's accent is green, so it cannot stand in. */
export const SLACK_BLUE = "#6EA8FE";
const COUNT_BLUE_DARK = "#9CC3FF";
/**
 * The reply count's light-surface blue, and the fallback when the surface colour cannot be read. 4.81:1 on #FFFFFF but
 * 3.61:1 on #181B1A, so it fails AA (4.5:1) for 12px text on dark. No single blue passes 4.5:1 on both: that needs a
 * relative luminance of at most 0.183 for white and at least 0.223 for #181B1A. This one is the safer guess, since its
 * worst case is 3.6:1, against 1.8:1 for #9CC3FF on white.
 */
const COUNT_BLUE_LIGHT = "#2F6FD6";

function channels(color: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1];
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
    return [r, g, b];
  }
  // rgb(r, g, b), rgba(r, g, b, a) and the space form rgb(r g b / a); the alpha is ignored, as in the 8-digit hex.
  const fn = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*(?:[,/]\s*[\d.]+%?\s*)?\)$/i.exec(color);
  if (!fn) return null;
  const [r, g, b] = [fn[1], fn[2], fn[3]].map(Number);
  return r > 255 || g > 255 || b > 255 ? null : [r, g, b];
}

/** True when the colour has a relative luminance below 0.5, false when above. Reads #rgb, #rrggbb, #rrggbbaa, rgb() and rgba(); null for anything else. */
export function isDarkSurface(color: string): boolean | null {
  const rgb = channels(color);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;
}

/** The reply count's blue in Needs your reply: light on a dark surface, darker on a light one or one it cannot read. The plugin theme has no appearance field, so surface0 stands in. */
export function countBlue(surface0: string): string {
  return isDarkSurface(surface0) === true ? COUNT_BLUE_DARK : COUNT_BLUE_LIGHT;
}

/** The accessibility label of a row's link. Unread rows say so first. */
export function rowLinkLabel(item: SlackItem, unread: boolean): string {
  return `${unread ? "Unread. " : ""}Open in Slack: ${item.from}, ${whereLine(item)}. ${rowText(item)}`;
}
