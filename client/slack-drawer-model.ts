import type { Digest, ItemKind, SlackItem } from "../shared/slack-drawer";

export const KIND_LABEL: Record<ItemKind, string> = {
  dm: "Direct messages",
  mention: "Mentions",
  thread: "Threads you're in",
};

const KIND_ORDER: ItemKind[] = ["dm", "mention", "thread"];

export function groupByKind(items: SlackItem[]): { kind: ItemKind; items: SlackItem[] }[] {
  return KIND_ORDER.map((kind) => ({ kind, items: items.filter((item) => item.kind === kind) })).filter(
    (group) => group.items.length > 0,
  );
}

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
