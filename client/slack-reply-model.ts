// Slack reply draft: logic for the inline Reply box in the Slack tray. The draft lives in panel memory only.
// Rephrase state goes through the S3 functions in sulti-panel-model.ts, never a copy.
// The hook (use-slack-reply.ts) holds the store and wires the real effects; Rephrase runs through the shared useRephrase.
import { itemKey, type SlackItem } from "../shared/slack-drawer";
import { isHttps, whereLine } from "./slack-drawer-model";
import { editText, IDLE_REPHRASE, type RephraseState } from "./voice/sulti-panel-model";

export const REPLY_FOOTER = "Paseo never posts to Slack. Copy and send it yourself.";
/** How long the Copy button reads "Copied". */
export const COPIED_MS = 1500;

export interface ReplyDraft {
  /** The draft's identity: the row key it was opened on. It never changes, so a run in flight stays tied to this draft. */
  key: string;
  /** The key of the row the draft sits under now. It differs from `key` after a DM row moved to its conversation's newer message. */
  rowKey: string;
  /** The `ts` of the row the draft sits under now. A DM draft follows only to a message newer than this. */
  rowTs: string;
  channelId: string;
  kind: SlackItem["kind"];
  to: string;
  where: string;
  /** The item's one-line summary, sent to Rephrase as background only. */
  summary: string;
  permalink?: string;
  text: string;
  rephrase: RephraseState;
  copied: boolean;
  /** The row is no longer in the tray's items, but the draft has text, so it stays open above the sections. */
  detached: boolean;
}

/** The only two things a reply does outside the panel. Rephrase is not here: it runs through useRephrase, and its context never holds the permalink. */
export interface ReplyEffects {
  copy: (text: string) => Promise<void>;
  open: (url: string) => Promise<void>;
}

/** Where the current draft lives. An async step re-reads it after each await, so a draft that was closed or replaced meanwhile is left alone. */
export interface ReplyStore {
  get: () => ReplyDraft | null;
  set: (next: ReplyDraft | null) => void;
}

export function openDraft(item: SlackItem): ReplyDraft {
  return {
    key: itemKey(item),
    rowKey: itemKey(item),
    rowTs: item.ts,
    channelId: item.channelId,
    kind: item.kind,
    to: item.from,
    where: whereLine(item),
    summary: item.summary,
    permalink: item.permalink,
    text: "",
    rephrase: IDLE_REPHRASE,
    copied: false,
    detached: false,
  };
}

/** Reply on a row. The row whose draft is already open keeps it; another row replaces it and drops the first text. */
export function replaceDraft(current: ReplyDraft | null, item: SlackItem): ReplyDraft {
  return current && current.rowKey === itemKey(item) ? current : openDraft(item);
}

/** A new text makes a stale Undo idle and clears Copied. */
export function editDraft(draft: ReplyDraft, text: string): ReplyDraft {
  return { ...draft, text, rephrase: editText(draft.rephrase, text), copied: false };
}

export function closeDraft(_draft: ReplyDraft): null {
  return null;
}

/**
 * After a refresh, for a draft whose row is no longer listed under `rowKey`:
 * - A DM draft follows its conversation to the newest listed DM message in the same channel, only if it is newer than the row the draft sits under. Slack's `ts` is the
 *   message's own, so a new message gives the row a new key. A thread or mention has no thread id in the item, so it cannot follow.
 * - Otherwise an empty draft closes, and one with text stays, marked detached.
 * A row that comes back clears detached. A chip or search filter does not call this.
 * Returns the same object when nothing changes.
 */
export function pruneDraft(draft: ReplyDraft | null, items: readonly SlackItem[]): ReplyDraft | null {
  if (!draft) return null;
  if (items.some((item) => itemKey(item) === draft.rowKey)) return draft.detached ? { ...draft, detached: false } : draft;
  if (draft.kind === "dm") {
    const latest = items
      .filter((item) => item.kind === "dm" && item.channelId === draft.channelId && Number(item.ts) > Number(draft.rowTs))
      .sort((a, b) => Number(b.ts) - Number(a.ts))[0];
    if (latest) return { ...draft, rowKey: itemKey(latest), rowTs: latest.ts, where: whereLine(latest), summary: latest.summary, permalink: latest.permalink, detached: false };
  }
  if (!draft.text.trim()) return null;
  return draft.detached ? draft : { ...draft, detached: true };
}

/** The draft's identity when it sits under `rowKey`, else null. The tray captures this before an await, because the draft may follow to another row meanwhile. */
export function draftKeyForRow(draft: ReplyDraft | null, rowKey: string): string | null {
  return draft && draft.rowKey === rowKey ? draft.key : null;
}

/**
 * Where the tray shows the draft: under its row, or above the sections with a note when the row is not on screen.
 * A focused draft that is already above stays above when its row comes back, because React moves a focused node and
 * Chromium can drop the focus; it moves once focus is lost. `previous` is where the last render put it.
 */
export function draftPlacement(
  draft: ReplyDraft | null,
  visible: readonly SlackItem[],
  focus: { focused: boolean; previous: "none" | "row" | "above" } = { focused: false, previous: "none" },
): { where: "none" | "row" | "above"; note: string | null } {
  if (!draft) return { where: "none", note: null };
  if (draft.detached) return { where: "above", note: "No longer in your Slack list" };
  if (visible.some((item) => itemKey(item) === draft.rowKey)) return focus.focused && focus.previous === "above" ? { where: "above", note: null } : { where: "row", note: null };
  return { where: "above", note: "Hidden by your filter" };
}

/**
 * The focused draft key after the draft changed. A draft's key is the row it opened on, so if the draft closes while its
 * input has focus (the input unmounts and `onBlur` may not fire), the next draft on that row would start out "focused".
 * Any change of draft key, including to or from null, drops focus; otherwise it is kept.
 */
export function focusAfterDraft(focusedKey: string | null, previousDraftKey: string | null, draftKey: string | null): string | null {
  return previousDraftKey === draftKey ? focusedKey : null;
}

/** One entry of the tray's flat list. The tray renders these as siblings, so moving the draft is a keyed move and its input stays mounted. */
export type TrayEntry =
  | { kind: "title"; key: string; section: "needs" | "recent" }
  | { kind: "row"; key: string; item: SlackItem; muted: boolean }
  | { kind: "draft"; key: string; note: string | null };

/** Titles, rows and the draft in render order. The draft entry's key is `draft:<draft.key>` wherever it sits. */
export function trayEntries(
  sections: { needsReply: readonly SlackItem[]; recent: readonly SlackItem[] },
  draft: ReplyDraft | null,
  placement: { where: "none" | "row" | "above"; note: string | null },
): TrayEntry[] {
  const draftEntry: TrayEntry | null = draft && placement.where !== "none" ? { kind: "draft", key: `draft:${draft.key}`, note: placement.note } : null;
  const entries: TrayEntry[] = [];
  if (draftEntry && placement.where === "above") entries.push(draftEntry);
  const add = (section: "needs" | "recent", items: readonly SlackItem[], muted: boolean) => {
    if (items.length === 0) return;
    entries.push({ kind: "title", key: `title:${section}`, section });
    for (const item of items) {
      entries.push({ kind: "row", key: itemKey(item), item, muted });
      if (draftEntry && placement.where === "row" && draft?.rowKey === itemKey(item)) entries.push(draftEntry);
    }
  };
  add("needs", sections.needsReply, false);
  add("recent", sections.recent, true);
  return entries;
}

/**
 * Copied belongs to the text that was copied (`draft.text` when it was set). When the text is anything else, as after a
 * Rephrase or Undo, which write the text without going through editDraft, Copied is cleared and stays cleared.
 */
export function clearStaleCopied(draft: ReplyDraft, text: string): ReplyDraft {
  return draft.copied && draft.text !== text ? { ...draft, copied: false } : draft;
}

/** The draft as shown: the held fields, with the live text and Rephrase state from useRephrase. */
export function viewDraft(held: ReplyDraft, text: string, rephrase: RephraseState): ReplyDraft {
  return { ...clearStaleCopied(held, text), text, rephrase };
}

export function replyContext(draft: ReplyDraft): string {
  return `Replying to ${draft.to}, ${draft.where}: ${draft.summary}`;
}

/** Sets Copied if the draft that was copied is still the open one with the same text. False when it changed or closed meanwhile. */
function markCopied(store: ReplyStore, copied: ReplyDraft): boolean {
  const now = store.get();
  if (!now || now.key !== copied.key || now.text !== copied.text) return false;
  store.set({ ...now, copied: true });
  return true;
}

/** Copies the text. Rejects when the clipboard fails; Copied is set only on success and only on the same draft. */
export async function copyDraft(store: ReplyStore, effects: Pick<ReplyEffects, "copy">): Promise<"copied" | "stale" | "noop"> {
  const draft = store.get();
  if (!draft || !draft.text.trim()) return "noop";
  await effects.copy(draft.text);
  return markCopied(store, draft) ? "copied" : "stale";
}

/**
 * Copies, then opens the permalink the draft has after the copy (a DM follow can change it meanwhile).
 * A bad link before the copy copies nothing; one that turns bad during the copy leaves the text on the clipboard and opens nothing.
 * A failed copy, a changed draft or a failed open opens nothing, and Copied is set only after the open resolved.
 */
export async function openDraftInSlack(
  store: ReplyStore,
  effects: ReplyEffects,
): Promise<"opened" | "stale" | "noop" | "copy-failed" | "bad-link" | "bad-link-after-copy" | "open-failed"> {
  const draft = store.get();
  if (!draft || !draft.permalink || !draft.text.trim()) return "noop";
  if (!isHttps(draft.permalink)) return "bad-link";
  try {
    await effects.copy(draft.text);
  } catch {
    return "copy-failed";
  }
  const now = store.get();
  if (!now || now.key !== draft.key || now.text !== draft.text) return "stale";
  if (!now.permalink || !isHttps(now.permalink)) return "bad-link-after-copy";
  try {
    await effects.open(now.permalink);
  } catch {
    return "open-failed";
  }
  markCopied(store, draft);
  return "opened";
}
