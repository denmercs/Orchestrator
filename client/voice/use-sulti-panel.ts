import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { contextSessionsRpc, type ContextStatus } from "../../shared/context";
import { sultiPanelRead, sultiRephrase, sultiStripSend } from "../../shared/voice/sulti-strip";
import { SULTI_STRIP_POLL_MS } from "../../shared/timing";
import { canSendWith, sentText, type SultiCard } from "./ask-sulti-card-model";
import { IDLE_REPHRASE, nextReading, type PanelReading } from "./sulti-panel-model";
import { useRephrase } from "../use-rephrase";
import { statusLine } from "./sulti-strip-model";

export function useSultiPanel() {
  const read = useRpc(sultiPanelRead);
  const send = useRpc(sultiStripSend);
  const rephraseRpc = useRpc(sultiRephrase);
  const sessions = useRpc(contextSessionsRpc);
  const toast = useToast();
  const { text, rephrase, setText, put, rephraseOrUndo } = useRephrase(rephraseRpc);
  const [reading, setReading] = useState<PanelReading | null>(null);
  const [context, setContext] = useState<ContextStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [card, setCard] = useState<SultiCard | null>(null);
  const mounted = useRef(true);
  const sendEnabled = canSendWith(text, card, busy);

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

  return { reading, text, setText, card, setCard, clearCard, busy, status, sendEnabled, submit, rephrase, rephraseOrUndo, context };
}
