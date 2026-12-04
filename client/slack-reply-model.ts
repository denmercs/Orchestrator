// Slack reply draft: logic for the inline Reply box in the Slack tray. The draft lives in panel memory only.
// Rephrase state goes through the S3 functions in sulti-panel-model.ts, never a copy.
// The hook (use-slack-reply.ts) holds the store and wires the real effects; Rephrase runs through the shared useRephrase.
import { itemKey, type SlackItem } from "../shared/slack-drawer";
import { isHttps, whereLine } from "./slack-drawer-model";
import { editText, IDLE_REPHRASE, type RephraseState } from "./sulti-panel-model";

export const REPLY_FOOTER = "Paseo never posts to Slack. Copy and send it yourself.";
/** How long the Copy button reads "Copied". */
export const COPIED_MS = 1500;

export interface ReplyDraft {
  /** The draft's identity: the row key it was opened on. It never changes, so a run in flight stays tied to this draft. */
  key: string;
  /** The key of the row the draft sits under now. It differs from `key` after a DM row moved to its conversation's newer message. */
  rowKey: string;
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
  open: (url: string) => void;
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
 * - A DM draft follows its conversation to the newest listed DM message in the same channel. Slack's `ts` is the
 *   message's own, so a new message gives the row a new key. A thread or mention has no thread id in the item, so it cannot follow.
 * - Otherwise an empty draft closes, and one with text stays, marked detached.
 * A row that comes back clears detached. A chip or search filter does not call this.
 * Returns the same object when nothing changes.
 */
export function pruneDraft(draft: ReplyDraft | null, items: readonly SlackItem[]): ReplyDraft | null {
  if (!draft) return null;
  if (items.some((item) => itemKey(item) === draft.rowKey)) return draft.detached ? { ...draft, detached: false } : draft;
  if (draft.kind === "dm") {
    const latest = items.filter((item) => item.kind === "dm" && item.channelId === draft.channelId).sort((a, b) => Number(b.ts) - Number(a.ts))[0];
    if (latest) return { ...draft, rowKey: itemKey(latest), where: whereLine(latest), summary: latest.summary, permalink: latest.permalink, detached: false };
  }
  if (!draft.text.trim()) return null;
  return draft.detached ? draft : { ...draft, detached: true };
}

/** Where the tray shows the draft: under its row, or above the sections with a note when the row is not on screen. */
export function draftPlacement(draft: ReplyDraft | null, visible: readonly SlackItem[]): { where: "none" | "row" | "above"; note: string | null } {
  if (!draft) return { where: "none", note: null };
  if (draft.detached) return { where: "above", note: "No longer in your Slack list" };
  if (visible.some((item) => itemKey(item) === draft.rowKey)) return { where: "row", note: null };
  return { where: "above", note: "Hidden by your filter" };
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

/** Copies, then opens the permalink if the same draft with the same text is still open. A bad link, a failed copy or a changed draft opens nothing; a bad link copies nothing. */
export async function openDraftInSlack(
  store: ReplyStore,
  effects: ReplyEffects,
): Promise<"opened" | "stale" | "noop" | "copy-failed" | "bad-link"> {
  const draft = store.get();
  if (!draft || !draft.permalink || !draft.text.trim()) return "noop";
  if (!isHttps(draft.permalink)) return "bad-link";
  try {
    await effects.copy(draft.text);
  } catch {
    return "copy-failed";
  }
  if (!markCopied(store, draft)) return "stale";
  effects.open(draft.permalink);
  return "opened";
}
