// Slack reply draft for the panel. One draft at a time, in memory only: never written to disk
// and no Slack call. Its only RPC is the Rephrase one-shot, run through the shared useRephrase.
// The text and Rephrase state live in useRephrase; the rest of the draft is held here. Every other transition runs in slack-reply-model.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import type { SlackItem } from "../shared/slack-drawer";
import { rephraseText } from "../shared/rephrase";
import {
  clearStaleCopied,
  closeDraft,
  copyDraft,
  COPIED_MS,
  editDraft,
  openDraftInSlack,
  pruneDraft,
  replaceDraft,
  replyContext,
  type ReplyDraft,
  type ReplyEffects,
  type ReplyStore,
  viewDraft,
} from "./slack-reply-model";
import { IDLE_REPHRASE } from "./rephrase-model";
import { useRephrase } from "./use-rephrase";

export function useSlackReply(items: readonly SlackItem[]) {
  const rephraseRpc = useRpc(rephraseText);
  const toast = useToast();
  const flow = useRephrase(rephraseRpc);
  const { put, current, cancel, rephraseOrUndo } = flow;
  // Who, where, link and Copied. Its `text` and `rephrase` are not read; `flow` owns those.
  const [meta, setMeta] = useState<ReplyDraft | null>(null);
  const metaRef = useRef<ReplyDraft | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const draft: ReplyDraft | null = meta ? viewDraft(meta, flow.text, flow.rephrase) : null;

  const store = useMemo<ReplyStore>(
    () => ({
      get: () => {
        const head = metaRef.current;
        if (!head) return null;
        const box = current();
        return viewDraft(head, box.text, box.state);
      },
      set: (next) => {
        // A run in flight belongs to the draft it started on, so closing or opening another draft cancels it.
        if (next?.key !== metaRef.current?.key) cancel();
        metaRef.current = next;
        setMeta(next);
        if (next) put(next.text, next.rephrase);
        else put("", IDLE_REPHRASE);
      },
    }),
    [put, current, cancel],
  );
  const effects = useMemo<ReplyEffects>(() => ({ copy: copyText, open: openExternalUrl }), []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    };
  }, []);

  // Rephrase and Undo write the text without editDraft, so a Copied for the old text is cleared here.
  useEffect(() => {
    const held = metaRef.current;
    if (!held) return;
    const healed = clearStaleCopied(held, flow.text);
    if (healed !== held) {
      metaRef.current = healed;
      setMeta(healed);
    }
  }, [flow.text]);

  // Copied reads for COPIED_MS, then clears, if the same draft is still open.
  const flashCopied = useCallback(
    (key: string) => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => {
        const now = store.get();
        if (now && now.key === key) store.set({ ...now, copied: false });
      }, COPIED_MS);
    },
    [store],
  );

  const open = useCallback((item: SlackItem) => store.set(replaceDraft(store.get(), item)), [store]);

  const close = useCallback(() => {
    const now = store.get();
    if (now) store.set(closeDraft(now));
  }, [store]);

  // `draftKey` is a draft's identity, not a row key: the draft may have followed to another row since the caller read it.
  const closeIfDraft = useCallback(
    (draftKey: string) => {
      if (store.get()?.key === draftKey) close();
    },
    [store, close],
  );

  // After a refresh or a text change: an empty draft whose row is gone closes; one with text stays, detached; a returning row clears detached.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `flow.text` is the trigger: a text change re-prunes the draft, though the body never reads it
  useEffect(() => {
    const now = store.get();
    if (!now) return;
    const next = pruneDraft(now, items);
    if (next !== now) store.set(next);
  }, [items, flow.text, store]);

  const setText = useCallback(
    (text: string) => {
      const now = store.get();
      if (now) store.set(editDraft(now, text));
    },
    [store],
  );

  const rephrase = useCallback(async () => {
    const now = store.get();
    if (now) await rephraseOrUndo(replyContext(now));
  }, [store, rephraseOrUndo]);

  const copy = useCallback(async () => {
    const key = store.get()?.key;
    try {
      const result = await copyDraft(store, effects);
      if (result === "copied" && key && mounted.current) flashCopied(key);
      else if (result === "stale" && mounted.current) toast.error("Draft changed while copying. The earlier text is on your clipboard.");
    } catch {
      if (mounted.current) toast.error("Could not copy.");
    }
  }, [store, effects, flashCopied, toast]);

  const openInSlack = useCallback(async () => {
    const key = store.get()?.key;
    const result = await openDraftInSlack(store, effects);
    if (!mounted.current) return;
    if (result === "opened" && key) flashCopied(key);
    else if (result === "stale") toast.error("Draft changed. Nothing was opened.");
    else if (result === "copy-failed") toast.error("Could not copy. Nothing was opened.");
    else if (result === "open-failed") toast.error("Could not open Slack. Your reply is on your clipboard.");
    else if (result === "bad-link-after-copy") toast.error("Copied. That link is not a Slack https link, so nothing was opened.");
    else if (result === "bad-link") toast.error("That link is not a Slack https link. Nothing was copied or opened.");
  }, [store, effects, flashCopied, toast]);

  return { draft, open, close, closeIfDraft, setText, rephrase, copy, openInSlack };
}

export type SlackReplyState = ReturnType<typeof useSlackReply>;
