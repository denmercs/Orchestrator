import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SlackItem } from "../shared/slack-drawer";
import {
  clearStaleCopied,
  closeDraft,
  copyDraft,
  draftPlacement,
  COPIED_MS,
  editDraft,
  openDraft,
  openDraftInSlack,
  pruneDraft,
  REPLY_FOOTER,
  replaceDraft,
  replyContext,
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
    open: (...args) => {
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

test("the dismiss closes the draft only after tray.dismiss reports success", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes("await tray.dismiss(key)"));
  assert.ok(tray.indexOf("await tray.dismiss(key)") < tray.indexOf("reply.closeIfKey(key)"));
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
    open: (url) => {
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
    const { effects } = fakes({ copy: () => held.promise, open: (url) => void opened.push(url) });
    const store = storeOf(typed("hello"));
    const run = openDraftInSlack(store, effects);
    change(store);
    held.resolve();
    assert.equal(await run, "stale");
    assert.deepEqual(opened, []);
    assert.equal(store.current?.copied ?? false, false);
  }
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
  const panel = readFileSync(new URL("./use-sulti-panel.ts", import.meta.url), "utf8");
  assert.ok(panel.includes("useRephrase(rephraseRpc)"));
  assert.ok(!/const rephraseFlow\b/.test(panel));
});

test("the hook toasts a stale copy or open, and the tray disables Copy and Open in Slack while Rephrase runs", () => {
  const hook = readFileSync(new URL("./use-slack-reply.ts", import.meta.url), "utf8");
  assert.ok(hook.includes("Draft changed while copying. The earlier text is on your clipboard."));
  assert.ok(hook.includes("Draft changed. Nothing was opened."));
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes(`current.rephrase.kind === "busy"`));
  assert.equal(tray.match(/\|\| rephrasing\}/g)?.length, 2);
});

test("the tray shows a detached draft above the sections with a muted note", () => {
  const tray = readFileSync(new URL("./slack-tray.tsx", import.meta.url), "utf8");
  assert.ok(tray.includes("placement.note"));
  assert.ok(tray.includes("draftPlacement("));
});
