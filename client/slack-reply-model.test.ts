import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import {
  clearStaleCopied,
  closeDraft,
  copyDraft,
  draftKeyForRow,
  draftPlacement,
  COPIED_MS,
  editDraft,
  focusAfterDraft,
  openDraft,
  openDraftInSlack,
  pruneDraft,
  REPLY_FOOTER,
  replaceDraft,
  replyContext,
  trayEntries,
  type ReplyDraft,
  type ReplyEffects,
  type ReplyStore,
  viewDraft,
} from "./slack-reply-model";

const PERMALINK = "https://slack.example/archives/C1/p1";
const item = (over: Partial<SlackItem> = {}): SlackItem => ({
  kind: "thread",
  channelId: "C1",
  channel: "#dev",
  from: "Ana Ruiz",
  summary: "Can you look at the deploy?",
  ts: "1.0",
  needsReply: true,
  permalink: PERMALINK,
  ...over,
});

/** Fake effects that record every call, in order. */
function fakes(over: Partial<ReplyEffects> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const effects: ReplyEffects = {
    copy: async (...args) => {
      calls.push({ name: "copy", args });
    },
    open: async (...args) => {
      calls.push({ name: "open", args });
    },
    ...over,
  };
  return { calls, effects };
}

/** A store holding one draft, like the hook's ref. */
function storeOf(initial: ReplyDraft | null): ReplyStore & { current: ReplyDraft | null } {
  const store = {
    current: initial,
    get: () => store.current,
    set: (next: ReplyDraft | null) => {
      store.current = next;
    },
  };
  return store;
}

const typed = (text: string, over: Partial<SlackItem> = {}) => editDraft(openDraft(item(over)), text);

/** A promise settled by hand, to hold a call in flight. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- Draft state ---

test("openDraft shows who and where, with empty text and idle rephrase", () => {
  const draft = openDraft(item());
  assert.equal(draft.key, "C1:1.0");
  assert.equal(draft.rowKey, "C1:1.0");
  assert.equal(draft.to, "Ana Ruiz");
  assert.equal(draft.where, "Thread in #dev");
  assert.equal(draft.permalink, PERMALINK);
  assert.equal(draft.text, "");
  assert.deepEqual(draft.rephrase, { kind: "idle" });
  assert.equal(draft.copied, false);
  assert.equal(draft.detached, false);
});

test("editDraft changes the text and makes Undo stale", () => {
  const rewritten = { ...openDraft(item()), text: "new", rephrase: { kind: "rewritten" as const, original: "old", rewrite: "new", id: 1 } };
  assert.deepEqual(editDraft(rewritten, "new").rephrase, rewritten.rephrase);
  const edited = editDraft(rewritten, "new!");
  assert.equal(edited.text, "new!");
  assert.deepEqual(edited.rephrase, { kind: "idle" });
});

test("editDraft clears the Copied flag", () => {
  assert.equal(editDraft({ ...openDraft(item()), copied: true }, "x").copied, false);
});

test("closeDraft returns null", () => {
  assert.equal(closeDraft(openDraft(item())), null);
});

test("replaceDraft opens another item in place of the first and drops its text", () => {
  const first = typed("typed in the first");
  const second = replaceDraft(first, item({ ts: "2.0", from: "Bo" }));
  assert.equal(second.key, "C1:2.0");
  assert.equal(second.text, "");
  assert.equal(replaceDraft(null, item()).key, "C1:1.0");
});

test("replaceDraft on the row whose draft is open keeps the draft as it is", () => {
  const open = { ...typed("half written"), copied: true };
  assert.equal(replaceDraft(open, item()), open);
});

test("pruneDraft closes an empty draft whose row is gone", () => {
  assert.equal(pruneDraft(openDraft(item()), [item({ ts: "2.0" })]), null);
  assert.equal(pruneDraft(editDraft(openDraft(item()), "  \n "), []), null);
  assert.equal(pruneDraft(null, []), null);
});

test("pruneDraft keeps a draft with text whose row is gone, and marks it detached", () => {
  const draft = typed("half written");
  const kept = pruneDraft(draft, [item({ ts: "2.0" })]);
  assert.ok(kept);
  assert.equal(kept.detached, true);
  assert.equal(kept.text, "half written");
  assert.equal(kept.key, draft.key);
  assert.equal(pruneDraft(kept, []), kept, "already detached: nothing changes");
});

test("pruneDraft clears detached when the row is back, and leaves a listed draft as it is", () => {
  const detached = { ...typed("half written"), detached: true };
  const back = pruneDraft(detached, [item()]);
  assert.ok(back);
  assert.equal(back.detached, false);
  assert.equal(back.text, "half written");
  const listed = typed("half written");
  assert.equal(pruneDraft(listed, [item(), item({ ts: "2.0" })]), listed);
  assert.equal(listed.detached, false);
});

test("a detached draft whose text is edited to nothing closes on the next prune", () => {
  const detached = pruneDraft(typed("half written"), [])!;
  assert.equal(pruneDraft(detached, []), detached);
  const emptied = editDraft(detached, "  \n ");
  assert.equal(emptied.detached, true);
  assert.equal(pruneDraft(emptied, []), null);
});

test("a DM draft follows its conversation when a newer message gives the row a new key", () => {
  const draft = typed("half written", { kind: "dm", channel: "Ana", permalink: "https://slack.example/old" });
  const newer = item({ kind: "dm", channel: "Ana", ts: "5.0", summary: "Ana wrote again", permalink: "https://slack.example/new" });
  const older = item({ kind: "dm", channel: "Ana", ts: "3.0", summary: "older" });
  const moved = pruneDraft(draft, [older, newer, item({ ts: "9.0", channelId: "C2", kind: "dm" })]);
  assert.ok(moved);
  assert.equal(moved.detached, false);
  assert.equal(moved.rowKey, "C1:5.0");
  assert.equal(moved.key, draft.key, "the draft keeps its identity, so a Rephrase in flight still lands");
  assert.equal(moved.text, "half written");
  assert.equal(moved.permalink, "https://slack.example/new");
  assert.equal(moved.summary, "Ana wrote again");
});

test("a DM draft follows only forward: an older DM in the channel is not followed", () => {
  const onFive = (text: string) => typed(text, { kind: "dm", ts: "5.0" });
  const older = item({ kind: "dm", ts: "3.0", summary: "older" });
  assert.equal(pruneDraft(onFive(""), [older]), null, "empty draft closes");
  const kept = pruneDraft(onFive("half written"), [older])!;
  assert.equal(kept.detached, true, "draft with text detaches");
  assert.equal(kept.rowKey, "C1:5.0");
  assert.equal(kept.rowTs, "5.0");
  const newer = item({ kind: "dm", ts: "7.0", summary: "newer" });
  const moved = pruneDraft(onFive("half written"), [older, newer])!;
  assert.equal(moved.rowKey, "C1:7.0");
  assert.equal(moved.rowTs, "7.0", "the next follow compares against the new row");
  assert.equal(pruneDraft(moved, [older])!.detached, true, "and never steps back to the older DM");
});

test("a thread or mention draft does not follow a new message: nothing identifies the thread", () => {
  for (const kind of ["thread", "mention"] as const) {
    const draft = typed("half written", { kind });
    const kept = pruneDraft(draft, [item({ kind, ts: "5.0" })])!;
    assert.equal(kept.detached, true, kind);
    assert.equal(kept.rowKey, draft.rowKey, kind);
  }
  const dm = typed("half written", { kind: "dm" });
  assert.equal(pruneDraft(dm, [item({ kind: "dm", channelId: "C2", ts: "5.0" })])!.detached, true);
});

test("draftPlacement: under its row, above for a detached draft, above for a filtered-out row", () => {
  const draft = typed("hello");
  assert.deepEqual(draftPlacement(null, [item()]), { where: "none", note: null });
  assert.deepEqual(draftPlacement(draft, [item()]), { where: "row", note: null });
  assert.deepEqual(draftPlacement(draft, []), { where: "above", note: "Hidden by your filter" });
  assert.deepEqual(draftPlacement({ ...draft, detached: true }, [item()]), { where: "above", note: "No longer in your Slack list" });
  assert.deepEqual(draftPlacement({ ...draft, detached: true }, []), { where: "above", note: "No longer in your Slack list" });
});

test("draftKeyForRow gives the draft's key for its own row, null for another row or no draft", () => {
  const draft = typed("hello");
  assert.equal(draftKeyForRow(draft, "C1:1.0"), draft.key);
  assert.equal(draftKeyForRow(draft, "C1:2.0"), null);
  assert.equal(draftKeyForRow(null, "C1:1.0"), null);
});

test("a draft that followed to another row after the key was captured still matches by key", () => {
  const draft = typed("hello", { kind: "dm" });
  const captured = draftKeyForRow(draft, "C1:1.0")!;
  const moved = pruneDraft(draft, [item({ kind: "dm", ts: "5.0" })])!;
  assert.equal(moved.rowKey, "C1:5.0");
  assert.equal(moved.key, captured);
});

const entryKeys = (entries: ReturnType<typeof trayEntries>) => entries.map((entry) => entry.key);

test("trayEntries: one flat list, the draft right after its row", () => {
  const a = item({ ts: "1.0" });
  const b = item({ ts: "2.0" });
  const r = item({ ts: "3.0", needsReply: false });
  const sections = { needsReply: [a, b], recent: [r] };
  const draft = typed("hi", { ts: "2.0" });
  const rows = [a, b, r];
  const entries = trayEntries(sections, draft, draftPlacement(draft, rows));
  assert.deepEqual(entryKeys(entries), ["title:needs", "C1:1.0", "C1:2.0", `draft:${draft.key}`, "title:recent", "C1:3.0"]);
  assert.deepEqual(entryKeys(trayEntries(sections, null, draftPlacement(null, rows))), ["title:needs", "C1:1.0", "C1:2.0", "title:recent", "C1:3.0"]);
});

test("trayEntries: a draft whose row is hidden or detached goes first, with its note", () => {
  const a = item({ ts: "1.0" });
  const sections = { needsReply: [a], recent: [] };
  const hidden = typed("hi", { ts: "9.0" });
  const above = trayEntries(sections, hidden, draftPlacement(hidden, [a]));
  assert.deepEqual(entryKeys(above), [`draft:${hidden.key}`, "title:needs", "C1:1.0"]);
  assert.equal(above[0].kind === "draft" && above[0].note, "Hidden by your filter");
  const detached = { ...typed("hi", { ts: "1.0" }), detached: true };
  assert.deepEqual(entryKeys(trayEntries(sections, detached, draftPlacement(detached, [a]))), [`draft:${detached.key}`, "title:needs", "C1:1.0"]);
});

test("trayEntries: the draft entry key is the same in every placement, and every key is unique", () => {
  const a = item({ ts: "1.0", kind: "dm" });
  const b = item({ ts: "2.0", kind: "dm", needsReply: false });
  const sections = { needsReply: [a], recent: [b] };
  const draft = typed("hi", { ts: "1.0", kind: "dm" });
  const under = trayEntries(sections, draft, draftPlacement(draft, [a, b]));
  const followed = { ...draft, rowKey: "C1:2.0", rowTs: "2.0" };
  const underOther = trayEntries(sections, followed, draftPlacement(followed, [a, b]));
  const above = trayEntries({ needsReply: [], recent: [] }, draft, draftPlacement(draft, []));
  for (const entries of [under, underOther, above]) {
    assert.equal(entries.filter((entry) => entry.key === `draft:${draft.key}`).length, 1);
    assert.equal(new Set(entryKeys(entries)).size, entries.length);
  }
  assert.deepEqual(entryKeys(underOther), ["title:needs", "C1:1.0", "title:recent", "C1:2.0", `draft:${draft.key}`]);
});

test("trayEntries: no rows and no draft is an empty list", () => {
  assert.deepEqual(trayEntries({ needsReply: [], recent: [] }, null, { where: "none", note: null }), []);
});

test("draftPlacement: a focused draft that is above stays above when its row comes back, then moves once focus is lost", () => {
  const draft = typed("hello");
  const rowBack = [item()];
  assert.deepEqual(draftPlacement(draft, rowBack, { focused: true, previous: "above" }), { where: "above", note: null });
  assert.deepEqual(draftPlacement(draft, rowBack, { focused: false, previous: "above" }), { where: "row", note: null });
  assert.deepEqual(draftPlacement({ ...draft, detached: true }, rowBack, { focused: true, previous: "above" }).where, "above");
});

test("draftPlacement: focus changes nothing when the draft was not above, or when it is still above anyway", () => {
  const draft = typed("hello");
  assert.deepEqual(draftPlacement(draft, [item()], { focused: true, previous: "row" }), { where: "row", note: null });
  assert.deepEqual(draftPlacement(draft, [item()], { focused: true, previous: "none" }), { where: "row", note: null });
  assert.deepEqual(draftPlacement(draft, [], { focused: true, previous: "above" }), { where: "above", note: "Hidden by your filter" });
  assert.deepEqual(draftPlacement({ ...draft, detached: true }, [], { focused: true, previous: "above" }), { where: "above", note: "No longer in your Slack list" });
  assert.deepEqual(draftPlacement(null, [item()], { focused: true, previous: "above" }), { where: "none", note: null });
});

test("the dismiss closes the draft only after tray.dismiss reports success", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes("await tray.dismiss(key)"));
  assert.ok(tray.includes("draftKeyForRow("));
  assert.ok(tray.indexOf("draftKeyForRow(") < tray.indexOf("await tray.dismiss(key)"), "the draft key is captured before the await");
  assert.ok(tray.indexOf("await tray.dismiss(key)") < tray.indexOf("reply.closeIfDraft("));
  const reply = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.ok(!reply.includes("closeIfKey"));
  assert.ok(/store\.get\(\)\?\.key === draftKey/.test(reply));
  assert.ok(tray.includes("Hidden by your filter") === false, "the note text lives in the model");
  const hook = readFileSync(new URL("./use-slack-tray.ts", import.meta.url), "utf8");
  assert.ok(/dismiss = useCallback\(\(key: string\) => load/.test(hook));
});

test("the hook runs the prune check on text changes too, toasts the stale copy truthfully, and guards flashCopied", () => {
  const hook = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.ok(hook.includes("[items, flow.text, store]"));
  assert.ok(hook.includes("Draft changed while copying. The earlier text is on your clipboard."));
  assert.ok(!hook.includes("Draft changed. Nothing was copied."));
  assert.ok(/result === "copied" && key && mounted\.current/.test(hook));
});

// --- Rephrase context ---

test("replyContext names the sender, place and summary", () => {
  assert.equal(replyContext(openDraft(item())), "Replying to Ana Ruiz, Thread in #dev: Can you look at the deploy?");
});

// --- Copy and Open in Slack ---

test("copyDraft copies the text and sets Copied", async () => {
  const { calls, effects } = fakes();
  const store = storeOf(typed("hello"));
  assert.equal(await copyDraft(store, effects), "copied");
  assert.equal(store.current?.copied, true);
  assert.deepEqual(calls, [{ name: "copy", args: ["hello"] }]);
});

test("copyDraft with an empty draft is a no-op", async () => {
  const { calls, effects } = fakes();
  const store = storeOf(openDraft(item()));
  assert.equal(await copyDraft(store, effects), "noop");
  assert.equal(store.current?.copied, false);
  assert.equal(calls.length, 0);
});

test("copyDraft rejects when the clipboard fails and does not set Copied", async () => {
  const { effects } = fakes({ copy: async () => Promise.reject(new Error("no clipboard")) });
  const store = storeOf(typed("hello"));
  await assert.rejects(copyDraft(store, effects), /no clipboard/);
  assert.equal(store.current?.copied, false);
});

test("Copied lands only on the draft that was copied", async () => {
  const held = deferred<void>();
  const { effects } = fakes({ copy: () => held.promise });
  const store = storeOf(typed("hello"));
  const run = copyDraft(store, effects);
  const other = replaceDraft(store.current, item({ ts: "2.0" }));
  store.set(other);
  held.resolve();
  await run;
  assert.equal(store.current, other);
  assert.equal(store.current?.copied, false);
});

test("openDraftInSlack copies first and opens the permalink only after copy resolves", async () => {
  const order: string[] = [];
  const held = deferred<void>();
  const { effects } = fakes({
    copy: async () => {
      order.push("copy-start");
      await held.promise;
      order.push("copy-done");
    },
    open: async (url) => {
      order.push(`open ${url}`);
    },
  });
  const store = storeOf(typed("hello"));
  const pending = openDraftInSlack(store, effects);
  await Promise.resolve();
  assert.deepEqual(order, ["copy-start"], "open waits for copy");
  held.resolve();
  assert.equal(await pending, "opened");
  assert.deepEqual(order, ["copy-start", "copy-done", `open ${PERMALINK}`]);
  assert.equal(store.current?.copied, true);
});

test("a rejected copy means nothing is opened", async () => {
  const { calls, effects } = fakes({ copy: async () => Promise.reject(new Error("no")) });
  assert.equal(await openDraftInSlack(storeOf(typed("hello")), effects), "copy-failed");
  assert.equal(calls.filter((call) => call.name === "open").length, 0);
});

test("openDraftInSlack is a no-op without a permalink, without text, or without a draft", async () => {
  const { calls, effects } = fakes();
  assert.equal(await openDraftInSlack(storeOf(typed("hello", { permalink: undefined })), effects), "noop");
  assert.equal(await openDraftInSlack(storeOf(openDraft(item())), effects), "noop");
  assert.equal(await openDraftInSlack(storeOf(null), effects), "noop");
  assert.equal(calls.length, 0);
});

test("openDraftInSlack opens https links only; anything else copies nothing and opens nothing", async () => {
  for (const permalink of ["http://slack.example/p1", "javascript:alert(1)", "not a url", "file:///etc/passwd", ""]) {
    const { calls, effects } = fakes();
    const store = storeOf(typed("hello", { permalink }));
    const expected = permalink === "" ? "noop" : "bad-link";
    assert.equal(await openDraftInSlack(store, effects), expected, permalink);
    assert.equal(calls.length, 0, permalink);
    assert.equal(store.current?.copied, false, permalink);
  }
  const { calls, effects } = fakes();
  assert.equal(await openDraftInSlack(storeOf(typed("hello")), effects), "opened");
  assert.deepEqual(
    calls.map((call) => call.name),
    ["copy", "open"],
  );
});

test("the model can call only copy and open, in that order, and the context has no permalink", async () => {
  const { calls, effects } = fakes();
  assert.deepEqual(Object.keys(effects).sort(), ["copy", "open"]);
  const store = storeOf(typed("pls look"));
  await copyDraft(store, effects);
  await openDraftInSlack(store, effects);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["copy", "copy", "open"],
  );
  const context = replyContext(store.current!);
  assert.ok(!context.includes(PERMALINK));
  assert.ok(!context.includes("slack.example"));
});

test("Copied clears when the text changes by Rephrase or Undo, and stays cleared if the text comes back", () => {
  const copied: ReplyDraft = { ...typed("pls look"), copied: true };
  assert.equal(clearStaleCopied(copied, "pls look"), copied, "same text keeps Copied");
  const rewritten = clearStaleCopied(copied, "REWRITTEN");
  assert.equal(rewritten.copied, false);
  const undone = clearStaleCopied(rewritten, "pls look");
  assert.equal(undone.copied, false);
});

test("viewDraft shows Copied only for the copied text", () => {
  const copied: ReplyDraft = { ...typed("pls look"), copied: true };
  assert.equal(viewDraft(copied, "pls look", copied.rephrase).copied, true);
  const view = viewDraft(copied, "REWRITTEN", copied.rephrase);
  assert.equal(view.copied, false);
  assert.equal(view.text, "REWRITTEN");
});

test("after copyDraft, a Rephrase write makes Copied false", async () => {
  const { effects } = fakes();
  const store = storeOf(typed("pls look"));
  await copyDraft(store, effects);
  assert.equal(store.current?.copied, true);
  assert.equal(viewDraft(store.current!, "REWRITTEN", store.current!.rephrase).copied, false);
});

test("Copied is not set when the text changed during the copy", async () => {
  const held = deferred<void>();
  const { effects } = fakes({ copy: () => held.promise });
  const store = storeOf(typed("hello"));
  const run = copyDraft(store, effects);
  store.set(editDraft(store.current!, "hello there"));
  held.resolve();
  assert.equal(await run, "stale");
  assert.equal(store.current?.copied, false);
});

test("openDraftInSlack opens nothing when the text changed during the copy", async () => {
  const held = deferred<void>();
  const { calls, effects } = fakes({ copy: () => held.promise });
  const store = storeOf(typed("hello"));
  const run = openDraftInSlack(store, effects);
  store.set(editDraft(store.current!, "hello there"));
  held.resolve();
  assert.equal(await run, "stale");
  assert.equal(calls.filter((call) => call.name === "open").length, 0);
  assert.equal(store.current?.copied, false);
});

test("openDraftInSlack opens nothing when the draft was closed or replaced during the copy", async () => {
  for (const change of [(store: ReturnType<typeof storeOf>) => store.set(null), (store: ReturnType<typeof storeOf>) => store.set(replaceDraft(store.current, item({ ts: "2.0" })))]) {
    const held = deferred<void>();
    const opened: string[] = [];
    const { effects } = fakes({ copy: () => held.promise, open: async (url) => void opened.push(url) });
    const store = storeOf(typed("hello"));
    const run = openDraftInSlack(store, effects);
    change(store);
    held.resolve();
    assert.equal(await run, "stale");
    assert.deepEqual(opened, []);
    assert.equal(store.current?.copied ?? false, false);
  }
});

test("openDraftInSlack opens the permalink the draft has after the copy, when a DM follow changed it", async () => {
  const held = deferred<void>();
  const opened: string[] = [];
  const { effects } = fakes({ copy: () => held.promise, open: async (url) => void opened.push(url) });
  const store = storeOf(typed("hello", { kind: "dm", permalink: "https://slack.example/old" }));
  const run = openDraftInSlack(store, effects);
  store.set({ ...store.current!, rowKey: "C1:5.0", rowTs: "5.0", permalink: "https://slack.example/new" });
  held.resolve();
  assert.equal(await run, "opened");
  assert.deepEqual(opened, ["https://slack.example/new"]);
  assert.equal(store.current?.copied, true);
});

test("a permalink that turns non-https during the copy opens nothing and says bad-link-after-copy, because the text is on the clipboard", async () => {
  for (const permalink of ["http://slack.example/p1", undefined]) {
    const held = deferred<void>();
    const { calls, effects } = fakes({ copy: () => held.promise });
    const store = storeOf(typed("hello"));
    const run = openDraftInSlack(store, effects);
    store.set({ ...store.current!, permalink });
    held.resolve();
    assert.equal(await run, "bad-link-after-copy", String(permalink));
    assert.equal(calls.filter((call) => call.name === "open").length, 0);
    assert.equal(store.current?.copied, false);
  }
});

test("a rejected open returns open-failed and Copied is not set", async () => {
  const { effects } = fakes({ open: async () => Promise.reject(new Error("no browser")) });
  const store = storeOf(typed("hello"));
  assert.equal(await openDraftInSlack(store, effects), "open-failed");
  assert.equal(store.current?.copied, false);
});

test("Copied is set only after open resolves", async () => {
  const held = deferred<void>();
  const { effects } = fakes({ open: () => held.promise });
  const store = storeOf(typed("hello"));
  const run = openDraftInSlack(store, effects);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.current?.copied, false, "open still pending");
  held.resolve();
  assert.equal(await run, "opened");
  assert.equal(store.current?.copied, true);
});

// --- Footer and guards ---

test("REPLY_FOOTER and COPIED_MS", () => {
  assert.equal(REPLY_FOOTER, "Paseo never posts to Slack. Copy and send it yourself.");
  assert.equal(COPIED_MS, 1500);
});

test("the tray has no 'Review before posting' text and shows the footer", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(!tray.includes("Review before posting"));
  assert.ok(tray.includes("REPLY_FOOTER"));
});

test("use-slack-reply has one useRpc, on sultiRephrase, and no Slack or Sulti RPCs", () => {
  const source = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.equal(source.match(/useRpc\(/g)?.length, 1);
  assert.ok(source.includes("useRpc(sultiRephrase)"));
  for (const banned of ["refreshSlackDrawer", "dismissSlackItem", "getSlackDrawer", "sultiStripSend", "mcp__"]) {
    assert.ok(!source.includes(banned), banned);
  }
  for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"\.\.\/shared\/slack-drawer"/g)) {
    const names = match[2].split(",").map((name) => name.trim().replace(/^type\s+/, "")).filter(Boolean);
    assert.ok(match[1] || names.every((name) => name === "itemKey" || name === "SlackItem"), match[0]);
  }
});

test("use-slack-reply runs the model's functions and the shared Rephrase flow, with no second run id or guard", () => {
  const source = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  for (const name of ["replaceDraft", "editDraft", "closeDraft", "pruneDraft", "copyDraft", "openDraftInSlack", "useRephrase(rephraseRpc)", "rephraseOrUndo(", "cancel()"]) {
    assert.ok(source.includes(name), name);
  }
  for (const banned of ["runId", "applyRewrite", "undoRephrase", "startRephrase", "rephraseFailed", "rephraseDraft"]) {
    assert.ok(!source.includes(banned), banned);
  }
});

test("both the Sulti box and the reply box use the one Rephrase hook", () => {
  const panel = readFileSync(new URL("./voice/use-sulti-panel.ts", import.meta.url), "utf8");
  assert.ok(panel.includes("useRephrase(rephraseRpc)"));
  assert.ok(!/const rephraseFlow\b/.test(panel));
});

test("the hook toasts a stale copy or open, and the tray disables Copy and Open in Slack while Rephrase runs", () => {
  const hook = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.ok(hook.includes("Draft changed while copying. The earlier text is on your clipboard."));
  assert.ok(hook.includes("Draft changed. Nothing was opened."));
  assert.ok(hook.includes("Copied. That link is not a Slack https link, so nothing was opened."));
  assert.ok(hook.includes("Nothing was copied or opened."), "the before-copy bad link keeps its text");
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes(`current.rephrase.kind === "busy"`));
  assert.equal(tray.match(/\|\| rephrasing\}/g)?.length, 2);
});

test("the hook awaits openExternalUrl and toasts an open failure; the row press catches a rejected open", () => {
  const hook = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.ok(hook.includes("open: openExternalUrl"));
  assert.ok(!hook.includes("void openExternalUrl"));
  assert.ok(hook.includes('Could not open Slack. Your reply is on your clipboard.'));
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes('"Could not open Slack."'));
  assert.ok(!tray.includes("void openExternalUrl"));
  assert.ok(tray.includes('"Could not dismiss. Try again."'));
});

test("the tray shows a detached draft above the sections with a muted note", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes("entry.note"));
  assert.ok(tray.includes("draftPlacement("));
  assert.ok(tray.includes("trayEntries("));
});

// A draft's key is the row it opened on. Focus belongs to one draft, so a close, a reopen or a move to another row drops it.
test("focusAfterDraft clears focus when the draft key changes and keeps it otherwise", () => {
  assert.equal(focusAfterDraft("a", "a", null), null, "closed while focused");
  assert.equal(focusAfterDraft("a", null, "a"), null, "reopened");
  assert.equal(focusAfterDraft("a", "a", "b"), null, "moved to another row");
  assert.equal(focusAfterDraft("a", "a", "a"), "a", "same draft keeps focus");
  assert.equal(focusAfterDraft(null, "a", "a"), null);
  assert.equal(focusAfterDraft(null, null, null), null);
});

test("the tray applies focusAfterDraft during render, not in an effect", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  // The call sits inside the render-time guard on the draft key; moved into a useEffect it would no longer match.
  assert.match(tray, /if \(lastDraftKey !== draftKey\) \{[^}]*setFocusedKey\(focusAfterDraft\(focusedKey, lastDraftKey, draftKey\)\);[^}]*\}/);
  assert.doesNotMatch(tray, /useEffect\(\(\) => \{[^}]*focusAfterDraft/);
});

// Mousedown on a draft control blurs the input first; if that released focus at once the draft would jump under its row mid-click.
test("the draft box counts as focused while focus is inside it, and the release is deferred", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  // The input and the four controls (Close, Tighten, Copy, Open in Slack) all hold and release.
  assert.equal(tray.match(/onFocus=\{\(\) => hold\(current\.key\)\}/g)?.length, 5);
  assert.equal(tray.match(/onBlur=\{release\}/g)?.length, 5);
  assert.ok(/setTimeout\(\(\) => setFocusedKey\(null\), 0\)/.test(tray), "release waits one tick");
  assert.ok(tray.includes("clearTimeout("), "a hold cancels the pending release, and unmount clears it");
  assert.ok(tray.includes('keyboardShouldPersistTaps="handled"'));
});

// react-native-web drops hitSlop, so on desktop the real padding is the target. The gutter keeps the × slop off the time and text.
test("ghost buttons get a vertical-only slop that stays inside the meta row's top margin, and the row keeps a 28px right gutter", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.equal(tray.match(/hitSlop=\{HIT_SLOP_GHOST\}/g)?.length, 2, "Ask Sulti and Reply");
  const slop = /const HIT_SLOP_GHOST = \{ top: (\d+), bottom: (\d+), left: 0, right: 0 \};/.exec(tray);
  assert.ok(slop, "no sideways slop, so the two buttons never overlap");
  const [top, bottom] = [Number(slop[1]), Number(slop[2])];
  const marginTop = Number(/meta: \{[^\n]*marginTop: (\d+)/.exec(tray)?.[1]);
  const padding = Number(/ghost: \{ paddingHorizontal: \d+, paddingVertical: (\d+) \}/.exec(tray)?.[1]);
  assert.ok(top <= marginTop, "the top slop must not reach the row link above");
  assert.ok(bottom <= 12, "the bottom slop must stay inside the row's bottom padding");
  assert.ok(top + bottom + 2 * padding + 16 >= 44, "about 44 high on native, with a 16px line of text");
  assert.ok(/rowLines:[^\n]*paddingRight: 28/.test(tray));
  assert.ok(tray.includes("react-native-web drops it"));
  assert.ok(!tray.includes("at least 44 by 44"));
});
