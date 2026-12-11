// The Rephrase flow as a hook, shared by the Sulti text box and the Slack reply box. The run itself is in rephrase-run.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { createRephraseRun, type RephraseCall } from "./rephrase-run";
import { editText, IDLE_REPHRASE, type RephraseState } from "./voice/sulti-panel-model";

export function useRephrase(call: RephraseCall) {
  const toast = useToast();
  const [text, setTextState] = useState("");
  const [rephrase, setRephrase] = useState<RephraseState>(IDLE_REPHRASE);
  // The latest text and state, so a rewrite that lands later can tell whether the box changed while it ran.
  const textRef = useRef("");
  const rephraseRef = useRef<RephraseState>(IDLE_REPHRASE);
  const mounted = useRef(true);
  const callRef = useRef(call);
  const toastRef = useRef(toast);
  callRef.current = call;
  toastRef.current = toast;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const put = useCallback((nextText: string, nextState: RephraseState) => {
    textRef.current = nextText;
    rephraseRef.current = nextState;
    setTextState(nextText);
    setRephrase(nextState);
  }, []);

  const runner = useMemo(
    () =>
      createRephraseRun({
        call: (input) => callRef.current(input),
        read: () => ({ text: textRef.current, state: rephraseRef.current }),
        write: put,
        fail: (message) => toastRef.current.error(message),
        isAlive: () => mounted.current,
      }),
    [put],
  );

  const setText = useCallback((next: string) => put(next, editText(rephraseRef.current, next)), [put]);
  /** The box as it is now, read from the refs rather than the last render. */
  const current = useCallback(() => ({ text: textRef.current, state: rephraseRef.current }), []);

  return { text, rephrase, setText, put, current, rephraseOrUndo: runner.run, cancel: runner.cancel };
}
