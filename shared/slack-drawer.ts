// Slack drawer contracts: a read-only list of Slack messages that need the user. See server/slack-drawer.ts.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ItemKindSchema = z.enum(["dm", "mention", "thread"]);
export type ItemKind = z.infer<typeof ItemKindSchema>;

/** One Slack message that may need the user's attention. Only a short summary, never the message text. */
export const SlackItemSchema = z.object({
  kind: ItemKindSchema,
  channelId: z.string(),
  channel: z.string(),
  from: z.string(),
  summary: z.string(),
  ts: z.string(),
  permalink: z.string().optional(),
});
export type SlackItem = z.infer<typeof SlackItemSchema>;

export const DigestStatusSchema = z.enum(["idle", "running", "ok", "error", "paused"]);
export type DigestStatus = z.infer<typeof DigestStatusSchema>;

export const DigestSchema = z.object({
  status: DigestStatusSchema,
  items: z.array(SlackItemSchema),
  fetchedAt: z.string().nullable(),
  error: z.string().nullable(),
  costUsd: z.number().nullable(),
});
export type Digest = z.infer<typeof DigestSchema>;

export const getSlackDrawer = defineRpc({
  name: "orchestration.slack-drawer.get",
  input: z.object({}),
  output: DigestSchema,
});

export const refreshSlackDrawer = defineRpc({
  name: "orchestration.slack-drawer.refresh",
  input: z.object({}),
  output: DigestSchema,
});

/** Hides an item in the drawer only. Nothing is sent to Slack. */
export const dismissSlackItem = defineRpc({
  name: "orchestration.slack-drawer.dismiss",
  input: z.object({ key: z.string() }),
  output: DigestSchema,
});

export function itemKey(item: Pick<SlackItem, "channelId" | "ts">): string {
  return `${item.channelId}:${item.ts}`;
}
