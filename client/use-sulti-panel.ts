import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { contextSessionsRpc, type ContextStatus } from "../shared/context";
import { sultiPanelRead, sultiRephrase, sultiStripSend } from "../shared/sulti-strip";
import { SULTI_STRIP_POLL_MS } from "../shared/timing";
import { canSendWith, sentText, type SultiCard } from "./ask-sulti-card-model";
import {
  applyRewrite,
  editText,
  IDLE_REPHRASE,
  nextReading,
  type PanelReading,
  rephraseFailed,
  type RephraseState,
  startRephrase,
  undoRephrase,
} from "./sulti-panel-model";
import { statusLine } from "./sulti-strip-model";

export function useSultiPanel() {
  const read = useRpc(sultiPanelRead);
  const send = useRpc(sultiStripSend);
  const rephraseRpc = useRpc(sultiRephrase);
  const sessions = useRpc(contextSessionsRpc);
  const toast = useToast();
  const [reading, setReading] = useState<PanelReading | null>(null);
  const [text, setTextState] = useState("");
  const [rephrase, setRephrase] = useState<RephraseState>(IDLE_REPHRASE);
  const [context, setContext] = useState<ContextStatus | null>(null);
  // The latest text and rephrase state, so a rewrite that lands later can tell whether the box changed while it ran.
  const textRef = useRef("");
  const rephraseRef = useRef<RephraseState>(IDLE_REPHRASE);
  const runId = useRef(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [card, setCard] = useState<SultiCard | null>(null);
  const mounted = useRef(true);
  const sendEnabled = canSendWith(text, card, busy);

  const put = useCallback((nextText: string, nextState: RephraseState) => {
    textRef.current = nextText;
    rephraseRef.current = nextState;
    setTextState(nextText);
    setRephrase(nextState);
  }, []);

  const setText = useCallback(
    (next: string) => put(next, editText(rephraseRef.current, next)),
    [put],
  );

  const refresh = useCallback(async () => {
    try {
      const next = await read({});
      if (mounted.current) setReading((prev) => nextReading(prev, next));
      if (next.sultiId) {
        // The pill keeps its last value when this read fails.
        const [sultiContext] = await sessions({ agentIds: [next.sultiId] }).catch(() => [undefined]);
        if (mounted.current && sultiContext !== undefined) setContext(sultiContext);
      }
    } catch (cause) {
      if (mounted.current) {
        setReading((prev) => ({
          sultiId: prev?.sultiId ?? null,
          messages: prev?.messages ?? [],
          error: cause instanceof Error ? cause.message : "Could not read Sulti.",
        }));
      }
    }
  }, [read, sessions]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), SULTI_STRIP_POLL_MS);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [refresh]);

  const submit = useCallback(async () => {
    if (!canSendWith(text, card, busy)) return;
    setBusy(true);
    try {
      const result = await send({ text: sentText(card, text) });
      if (!mounted.current) return;
      put("", IDLE_REPHRASE);
      setCard(null);
      setStatus(statusLine(result));
      await refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not send to Sulti.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [text, card, busy, send, refresh, toast, put]);

  const clearCard = useCallback(() => setCard(null), []);

  // The Rephrase pill: rewrite the draft, or Undo a rewrite. A rewrite for text the user changed meanwhile is dropped.
  const rephraseOrUndo = useCallback(async () => {
    const state = rephraseRef.current;
    if (state.kind === "busy") return;
    if (state.kind === "rewritten") {
      const undone = undoRephrase(state, textRef.current);
      put(undone.text, undone.state);
      return;
    }
    const sent = textRef.current;
    if (!sent.trim()) return;
    const id = ++runId.current;
    put(sent, startRephrase(sent, id));
    try {
      const result = await rephraseRpc({ text: sent });
      if (!mounted.current) return;
      const applied = applyRewrite(rephraseRef.current, textRef.current, result.text, id);
      put(applied.text, applied.state);
    } catch (cause) {
      if (!mounted.current) return;
      const current = rephraseRef.current;
      // Only the latest run may reset the pill or toast; an older failure leaves a newer run alone.
      if (id !== runId.current) return;
      put(textRef.current, rephraseFailed(current));
      toast.error(cause instanceof Error ? cause.message : "Could not rephrase.");
    }
  }, [rephraseRpc, toast, put]);

  return { reading, text, setText, card, setCard, clearCard, busy, status, sendEnabled, submit, rephrase, rephraseOrUndo, context };
}
