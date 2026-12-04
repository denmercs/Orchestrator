import assert from "node:assert/strict";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import { ago, groupByKind, statusLine } from "./slack-drawer-model";

const item = (kind: SlackItem["kind"]): SlackItem => ({ kind, channelId: "C", channel: "c", from: "A", summary: "s", ts: "1.0" });

test("groups come in a fixed order: DMs, mentions, threads", () => {
  assert.deepEqual(groupByKind([item("thread"), item("dm")]).map((g) => g.kind), ["dm", "thread"]);
});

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
