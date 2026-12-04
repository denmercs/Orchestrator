// Slack drawer: the read-only `claude -p` call that collects Slack messages needing the user, and the pure
// helpers that turn its output into the drawer list. The poller lives in slack-drawer-poller.ts.
import { z } from "zod";
import { type SlackItem, SlackItemSchema, itemKey } from "../shared/slack-drawer";

// Read-only is enforced by the CLI, not the prompt: `--tools ToolSearch` drops every built-in tool,
// `--allowedTools` approves only Slack search, `dontAsk` denies anything unapproved instead of prompting,
// and `--disallowedTools` names the Slack write tools as a second guard. ToolSearch stays on so other
// connectors stay deferred; loading every connector's schema up front costs ~40x more per run.
// Unlike cliArgs in claude-cli.ts, this run needs the user's settings, since that is where the
// claude.ai Slack connector comes from.
export const SEARCH_TOOL = "mcp__claude_ai_Slack__slack_search_public_and_private";

export const SLACK_WRITE_TOOLS = [
  "slack_send_message",
  "slack_send_message_draft",
  "slack_schedule_message",
  "slack_add_reaction",
  "slack_create_canvas",
  "slack_update_canvas",
  "slack_create_conversation",
  "slack_create_list",
  "slack_update_list",
  "slack_add_list_record",
  "slack_update_list_record",
  "slack_add_list_comment",
  "slack_update_list_comment",
  "slack_get_file_upload_url",
  "slack_complete_file_upload",
].map((name) => `mcp__claude_ai_Slack__${name}`);

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["dm", "mention", "thread"] },
          channelId: { type: "string" },
          channel: { type: "string" },
          from: { type: "string" },
          summary: { type: "string" },
          ts: { type: "string" },
          permalink: { type: "string" },
          needsReply: { type: "boolean" },
          preview: { type: "string" },
          replies: { type: "integer" },
        },
        required: ["kind", "channelId", "channel", "from", "summary", "ts", "needsReply"],
      },
    },
  },
  required: ["items"],
};

const SYSTEM_PROMPT =
  "You collect Slack messages that need the user's attention, plus recent ones the user already handled, and return structured output only. " +
  "You are read-only: never send, react, draft, schedule, or change anything.";

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function buildPrompt(now: Date, lookbackHours: number): string {
  const after = new Date(now.getTime() - lookbackHours * 3_600_000);
  const afterUnix = Math.floor(after.getTime() / 1000);
  // Slack's after: filter is exclusive of the day given, so step back one more day and
  // let the unix `after` parameter do the precise cut.
  const afterDay = isoDate(new Date(after.getTime() - 86_400_000));
  const common = `sort=timestamp, response_format=detailed, include_context=false, limit=20, after=${afterUnix}`;
  return [
    `First load the search tool with ToolSearch query 'select:${SEARCH_TOOL}'.`,
    "The tool description gives the current user's Slack user_id; call it ME.",
    `Run three searches (${common}):`,
    `1. DMs and group DMs: channel_types=im,mpim, filters 'after:${afterDay}'. kind=dm.`,
    `2. Mentions: filters '<@ME> after:${afterDay}' (put the real id in place of ME). kind=mention.`,
    `3. Threads ME is in: filters 'is:thread with:<@ME> after:${afterDay}'. Skip anything already listed. kind=thread.`,
    "For each result return channelId, channel (its display name), from (sender display name), ts (Message_ts), permalink, needsReply, preview, replies and summary.",
    "needsReply: true when the latest message in the conversation is from someone else and still waits on ME. false (a Recent item) when ME sent the last message or the conversation is already handled.",
    `Recent: include conversations from the last ${lookbackHours} hours that ME already handled as needsReply=false, at most ${RECENT_MAX}, newest first.`,
    "preview: the latest message's real text cut to about 120 characters; for a Recent item whose latest message is from ME, start it with 'You: '. Leave out passwords, tokens, phone numbers and emails.",
    "replies: the number of replies in the thread, when it is a thread.",
    "summary: one neutral line under 100 characters saying what is being asked or shared. Do not quote the message. Leave out passwords, tokens, phone numbers and emails.",
    "If a search fails or returns nothing, continue with the others. Return an empty list if there is nothing.",
  ].join("\n");
}

// The prompt goes on stdin (buildPrompt), as RunCli expects.
export function buildClaudeArgs(): string[] {
  return [
    "-p",
    "--system-prompt",
    SYSTEM_PROMPT,
    "--model",
    "haiku",
    "--effort",
    "low",
    "--tools",
    "ToolSearch",
    "--allowedTools",
    "ToolSearch",
    SEARCH_TOOL,
    "--disallowedTools",
    ...SLACK_WRITE_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--max-budget-usd",
    "0.10",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(OUTPUT_SCHEMA),
  ];
}

const CliResultSchema = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  total_cost_usd: z.number().optional(),
  structured_output: z.object({ items: z.array(z.unknown()) }).optional(),
});

export interface ParsedRun {
  items: SlackItem[];
  costUsd: number | null;
}

/** Reads `claude -p --output-format json` output. Throws with a short reason on failure. */
export function parseCliOutput(stdout: string): ParsedRun {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("Claude returned output that is not JSON");
  }
  const parsed = CliResultSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Claude returned an unexpected result shape");
  const run = parsed.data;
  if (run.is_error) throw new Error(`Claude run failed (${run.subtype ?? "error"})`);
  if (!run.structured_output) throw new Error("Claude run returned no structured output");

  const items: SlackItem[] = [];
  for (const candidate of run.structured_output.items) {
    const item = SlackItemSchema.safeParse(candidate);
    if (item.success) items.push(item.data);
  }
  return { items: capRecent(dedupeAndSort(items)), costUsd: run.total_cost_usd ?? null };
}

export const RECENT_MAX = 10;

const KIND_RANK: Record<SlackItem["kind"], number> = { dm: 0, mention: 1, thread: 2 };

/** One entry per message, newest first. A needsReply copy beats a Recent one; then a DM outranks a mention outranks a thread. */
export function dedupeAndSort(items: SlackItem[]): SlackItem[] {
  const byKey = new Map<string, SlackItem>();
  for (const item of items) {
    const key = itemKey(item);
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, item);
    else if (item.needsReply !== existing.needsReply) {
      if (item.needsReply) byKey.set(key, item);
    } else if (KIND_RANK[item.kind] < KIND_RANK[existing.kind]) byKey.set(key, item);
  }
  return [...byKey.values()].sort((a, b) => Number(b.ts) - Number(a.ts));
}

/** Keeps every needsReply item and the RECENT_MAX newest Recent items. Order is kept. */
export function capRecent(items: SlackItem[]): SlackItem[] {
  const keep = new Set(
    items
      .filter((item) => !item.needsReply)
      .sort((a, b) => Number(b.ts) - Number(a.ts))
      .slice(0, RECENT_MAX),
  );
  return items.filter((item) => item.needsReply || keep.has(item));
}

export function withoutDismissed(items: SlackItem[], dismissed: ReadonlySet<string>): SlackItem[] {
  return items.filter((item) => !dismissed.has(itemKey(item)));
}

/** needsReply items not seen in any earlier run. These get a notification; Recent items never do. */
export function newItems(items: SlackItem[], seen: ReadonlySet<string>): SlackItem[] {
  return items.filter((item) => item.needsReply && !seen.has(itemKey(item)));
}

export interface WorkHours {
  startHour: number;
  endHour: number;
  weekdaysOnly: boolean;
}

export function isWorkTime(now: Date, hours: WorkHours): boolean {
  const day = now.getDay();
  if (hours.weekdaysOnly && (day === 0 || day === 6)) return false;
  const hour = now.getHours();
  return hour >= hours.startHour && hour < hours.endHour;
}

export function notificationText(fresh: SlackItem[]): { title: string; body: string } | null {
  if (fresh.length === 0) return null;
  if (fresh.length === 1) {
    const [item] = fresh;
    const where = item.kind === "dm" ? "DM" : `#${item.channel.replace(/^#/, "")}`;
    return { title: `Slack: ${item.from} (${where})`, body: item.summary };
  }
  return {
    title: `Slack: ${fresh.length} new items need you`,
    body: fresh
      .slice(0, 3)
      .map((item) => `${item.from}: ${item.summary}`)
      .join("\n"),
  };
}

/** Keeps the seen set from growing without bound. Slack ts values sort by time. */
export function pruneKeys(keys: Iterable<string>, max: number): string[] {
  return [...keys]
    .sort((a, b) => Number(b.split(":")[1]) - Number(a.split(":")[1]))
    .slice(0, max);
}
