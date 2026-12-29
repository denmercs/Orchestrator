import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import {
  SEARCH_TOOL,
  SLACK_WRITE_TOOLS,
  buildClaudeArgs,
  RECENT_MAX,
  buildPrompt,
  capRecent,
  dedupeAndSort,
  isWorkTime,
  newItems,
  notificationText,
  parseCliOutput,
  pruneKeys,
  withoutDismissed,
} from "./slack-drawer";
import { SlackDrawerPoller, loadStore, saveStore } from "./slack-drawer-poller";

const item = (over: Partial<SlackItem> = {}): SlackItem => ({
  kind: "dm",
  channelId: "D1",
  channel: "alex",
  from: "Alex",
  summary: "Asks for a review",
  ts: "1700000000.000100",
  needsReply: true,
  ...over,
});

const cliReply = (items: unknown[], cost = 0.01) =>
  JSON.stringify({ is_error: false, total_cost_usd: cost, structured_output: { items } });

function flagValues(args: string[], flag: string): string[] {
  const start = args.indexOf(flag);
  if (start < 0) return [];
  const values: string[] = [];
  for (let i = start + 1; i < args.length && !args[i].startsWith("--"); i++) values.push(args[i]);
  return values;
}

// Friday 9:00 local, inside work hours.
const WORKDAY = () => new Date(2026, 11, 4, 9);
const storeFile = () => join(mkdtempSync(join(tmpdir(), "slack-drawer-")), "nested", "state.json");

test("the CLI call can only use ToolSearch and the Slack search tool", () => {
  const args = buildClaudeArgs();
  assert.deepEqual(flagValues(args, "--tools"), ["ToolSearch"]);
  assert.deepEqual(flagValues(args, "--allowedTools"), ["ToolSearch", SEARCH_TOOL]);
  assert.deepEqual(flagValues(args, "--permission-mode"), ["dontAsk"]);
  assert.deepEqual(flagValues(args, "--model"), ["haiku"]);
});

test("every Slack write tool is explicitly denied", () => {
  const denied = flagValues(buildClaudeArgs(), "--disallowedTools");
  for (const name of ["slack_send_message", "slack_schedule_message", "slack_add_reaction", "slack_update_canvas"]) {
    assert.ok(denied.includes(`mcp__claude_ai_Slack__${name}`), name);
  }
  assert.deepEqual(denied, SLACK_WRITE_TOOLS);
  assert.ok(!denied.includes(SEARCH_TOOL));
});

test("the prompt asks for messages after the lookback window", () => {
  const now = new Date("2026-12-04T15:00:00Z");
  assert.match(buildPrompt(now, 24), new RegExp(`after=${Math.floor(now.getTime() / 1000) - 86_400}`));
});

test("parseCliOutput keeps valid items, drops malformed ones, and reports cost", () => {
  const run = parseCliOutput(cliReply([item(), { kind: "dm", summary: "missing fields" }], 0.006));
  assert.equal(run.items.length, 1);
  assert.equal(run.costUsd, 0.006);
});

test("parseCliOutput fails clearly on errors and garbage", () => {
  assert.throws(() => parseCliOutput("not json"), /not JSON/);
  assert.throws(() => parseCliOutput(JSON.stringify({ is_error: true, subtype: "error_max_budget_usd" })), /error_max_budget_usd/);
  assert.throws(() => parseCliOutput(JSON.stringify({ is_error: false })), /no structured output/);
});

test("dedupeAndSort keeps one entry per message, preferring dm over mention over thread, newest first", () => {
  const items = dedupeAndSort([
    item({ kind: "thread", channelId: "C1", ts: "100.1" }),
    item({ kind: "mention", channelId: "C1", ts: "100.1" }),
    item({ kind: "thread", channelId: "C2", ts: "200.1" }),
  ]);
  assert.deepEqual(
    items.map((i) => [i.channelId, i.kind]),
    [
      ["C2", "thread"],
      ["C1", "mention"],
    ],
  );
});

test("newItems and withoutDismissed filter by channel:ts key", () => {
  const a = item({ ts: "1.1" });
  const b = item({ ts: "2.2" });
  assert.deepEqual(newItems([a, b], new Set(["D1:1.1"])), [b]);
  assert.deepEqual(withoutDismissed([a, b], new Set(["D1:2.2"])), [a]);
});

test("isWorkTime respects hours and weekends", () => {
  const hours = { startHour: 8, endHour: 18, weekdaysOnly: true };
  assert.equal(isWorkTime(new Date(2026, 11, 4, 9), hours), true);
  assert.equal(isWorkTime(new Date(2026, 11, 4, 18), hours), false);
  assert.equal(isWorkTime(new Date(2026, 11, 5, 10), hours), false); // Saturday
});

test("notificationText names a single sender, or counts several", () => {
  assert.equal(notificationText([]), null);
  assert.deepEqual(notificationText([item()]), { title: "Slack: Alex (DM)", body: "Asks for a review" });
  assert.equal(notificationText([item({ kind: "mention", channel: "#ops" })])?.title, "Slack: Alex (#ops)");
  assert.match(notificationText([item(), item({ ts: "2" })])!.title, /2 new items/);
});

test("pruneKeys keeps the newest keys", () => {
  assert.deepEqual(pruneKeys(["C:1.0", "C:3.0", "C:2.0"], 2), ["C:3.0", "C:2.0"]);
});

test("store round-trips keys only and survives a missing file", async () => {
  const file = storeFile();
  assert.deepEqual(await loadStore(file), { seen: [], dismissed: [], primed: false });
  await saveStore({ seen: ["D1:1.1"], dismissed: [], primed: true }, file);
  assert.deepEqual(await loadStore(file), { seen: ["D1:1.1"], dismissed: [], primed: true });
});

test("poller: first check is quiet, later new items notify, summaries never reach disk", async () => {
  const file = storeFile();
  const replies = [cliReply([item({ ts: "1.1" })]), cliReply([item({ ts: "1.1" }), item({ ts: "2.2", from: "Sam" })])];
  const sent: string[] = [];
  const poller = new SlackDrawerPoller({
    run: async (args, input) => {
      assert.ok(args.includes("--json-schema"));
      assert.match(input, /ToolSearch/);
      return replies.shift()!;
    },
    storeFile: file,
    notify: { send: async (note) => void sent.push(note.title) },
    now: WORKDAY,
  });
  assert.equal((await poller.refresh()).items.length, 1);
  assert.deepEqual(sent, []);
  const second = await poller.refresh();
  assert.equal(second.items.length, 2);
  assert.deepEqual(sent, ["Slack: Sam (DM)"]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /Asks for a review/);
});

test("poller: dismiss hides an item and persists across a new poller", async () => {
  const file = storeFile();
  const run = async () => cliReply([item({ ts: "1.1" }), item({ ts: "2.2" })]);
  const poller = new SlackDrawerPoller({ run, storeFile: file, now: WORKDAY });
  await poller.refresh();
  assert.equal((await poller.dismiss("D1:1.1")).items.length, 1);
  const again = new SlackDrawerPoller({ run, storeFile: file, now: WORKDAY });
  await again.ensureStarted();
  assert.equal((await again.refresh()).items.length, 1);
  poller.stop();
  again.stop();
});

test("poller: a failed check reports the reason and keeps the poller usable", async () => {
  const poller = new SlackDrawerPoller({ run: async () => "boom", storeFile: storeFile(), now: WORKDAY });
  const digest = await poller.refresh();
  assert.equal(digest.status, "error");
  assert.match(digest.error ?? "", /not JSON/);
});

test("poller: outside work hours it pauses instead of running", async () => {
  let runs = 0;
  const poller = new SlackDrawerPoller({
    run: async () => {
      runs++;
      return cliReply([]);
    },
    storeFile: storeFile(),
    now: () => new Date(2026, 11, 5, 10), // Saturday
  });
  await poller.ensureStarted();
  poller.stop();
  assert.equal(poller.digest().status, "paused");
  assert.equal(runs, 0);
});

test("the lock flags stay the same and the schema and prompt carry the new fields", () => {
  const args = buildClaudeArgs();
  assert.deepEqual(flagValues(args, "--tools"), ["ToolSearch"]);
  assert.deepEqual(flagValues(args, "--allowedTools"), ["ToolSearch", SEARCH_TOOL]);
  assert.deepEqual(flagValues(args, "--permission-mode"), ["dontAsk"]);
  assert.deepEqual(flagValues(args, "--disallowedTools"), SLACK_WRITE_TOOLS);
  const schema = JSON.parse(flagValues(args, "--json-schema")[0]);
  const itemSchema = schema.properties.items.items;
  for (const name of ["needsReply", "preview", "replies"]) assert.ok(name in itemSchema.properties, name);
  assert.ok(itemSchema.required.includes("needsReply"));
  assert.ok(!itemSchema.required.includes("preview"));
  const prompt = buildPrompt(new Date("2026-12-04T15:00:00Z"), 24);
  assert.match(prompt, /You:/);
  assert.match(prompt, /Recent/);
  assert.match(prompt, new RegExp(`at most ${RECENT_MAX}\\b`));
  assert.match(prompt, /last 24 hours/);
  assert.match(buildPrompt(new Date("2026-12-04T15:00:00Z"), 6), /last 6 hours/);
  assert.doesNotMatch(buildPrompt(new Date("2026-12-04T15:00:00Z"), 6), /24 hours/);
  assert.equal("minimum" in itemSchema.properties.replies, false);
  assert.equal(itemSchema.properties.replies.type, "integer");
  assert.doesNotMatch(prompt, /Skip messages sent by ME/);
});

test("parseCliOutput applies defaults to older output and drops invalid new fields", () => {
  const { needsReply: _n, ...old } = item();
  const run = parseCliOutput(
    cliReply([
      old,
      item({ ts: "2.2", needsReply: "yes" as unknown as boolean }),
      item({ ts: "3.3", replies: -1 }),
      item({ ts: "4.4", replies: 1.5 }),
      item({ ts: "5.5", needsReply: false, preview: "ok thanks", replies: 3 }),
    ]),
  );
  assert.deepEqual(run.items.map((i) => i.ts), ["1700000000.000100", "5.5"]);
  const legacy = run.items.find((i) => i.ts === "1700000000.000100")!;
  assert.equal(legacy.needsReply, true);
  assert.equal(legacy.preview, undefined);
  assert.equal(legacy.replies, undefined);
  assert.equal(run.items[1].replies, 3);
});

test("parseCliOutput truncates a long preview to 200 characters and keeps the item", () => {
  const run = parseCliOutput(cliReply([item({ preview: "x".repeat(500) })]));
  assert.equal(run.items.length, 1);
  assert.equal(run.items[0].preview?.length, 200);
});

test("dedupeAndSort prefers the needsReply copy of the same message", () => {
  const out = dedupeAndSort([
    item({ kind: "dm", ts: "1.1", needsReply: false }),
    item({ kind: "thread", ts: "1.1", needsReply: true }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].needsReply, true);
  assert.equal(out[0].kind, "thread");
});

test("capRecent keeps every needsReply item and the 10 newest Recent ones", () => {
  assert.equal(RECENT_MAX, 10);
  const recent = Array.from({ length: 12 }, (_, i) => item({ ts: `${100 + i}.0`, needsReply: false }));
  const need = [item({ ts: "1.0" }), item({ ts: "2.0" })];
  const out = capRecent([...recent, ...need]);
  assert.equal(out.filter((i) => i.needsReply).length, 2);
  const kept = out.filter((i) => !i.needsReply).map((i) => i.ts);
  assert.equal(kept.length, 10);
  assert.ok(!kept.includes("100.0") && !kept.includes("101.0"));
  assert.ok(kept.includes("111.0"));
  const run = parseCliOutput(cliReply(recent));
  assert.equal(run.items.length, 10);
});

test("newItems ignores Recent items", () => {
  const a = item({ ts: "1.1", needsReply: false });
  const b = item({ ts: "2.2" });
  assert.deepEqual(newItems([a, b], new Set()), [b]);
});

test("poller: Recent items never notify and the store holds no preview or summary text", async () => {
  const file = storeFile();
  const replies = [
    cliReply([item({ ts: "1.1" })]),
    cliReply([
      item({ ts: "1.1" }),
      item({ ts: "2.2", from: "Rae", needsReply: false, preview: "You: secret-preview-text", summary: "recent-summary" }),
      item({ ts: "3.3", from: "Sam", preview: "secret-preview-2" }),
    ]),
    cliReply([item({ ts: "2.2", from: "Rae" })]),
  ];
  const sent: string[] = [];
  const poller = new SlackDrawerPoller({
    run: async () => replies.shift()!,
    storeFile: file,
    notify: { send: async (note) => void sent.push(note.title) },
    now: WORKDAY,
  });
  await poller.refresh();
  await poller.refresh();
  assert.deepEqual(sent, ["Slack: Sam (DM)"]);
  const disk = readFileSync(file, "utf8");
  assert.doesNotMatch(disk, /secret-preview|recent-summary|Asks for a review/);
  assert.doesNotMatch(disk, /D1:2\.2/);
  await poller.refresh(); // Recent item reclassified as needsReply still counts as new
  assert.deepEqual(sent, ["Slack: Sam (DM)", "Slack: Rae (DM)"]);
});
