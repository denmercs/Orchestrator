// The Rephrase run, without React: one text box, a run id, a guard against late replies, and the failure message.
// `useRephrase` wraps it for the Sulti box and the Slack reply box, so there is one flow.
import { applyRewrite, rephraseFailed, type RephraseState, startRephrase, undoRephrase } from "./voice/sulti-panel-model";

export type RephraseCall = (input: { text: string; context?: string }) => Promise<{ text: string }>;

export interface RephraseHost {
  call: RephraseCall;
  /** The box as it is now. */
  read: () => { text: string; state: RephraseState };
  write: (text: string, state: RephraseState) => void;
  /** Shows a failure (a toast). Called only for the latest run. */
  fail: (message: string) => void;
  /** False once the panel unmounted. */
  isAlive: () => boolean;
}

export function createRephraseRun(host: RephraseHost) {
  let runId = 0;
  return {
    /** Rewrite the text, or Undo a rewrite. A rewrite for text the user changed meanwhile is dropped. */
    async run(context?: string): Promise<void> {
      const { text: sent, state } = host.read();
      if (state.kind === "busy") return;
      if (state.kind === "rewritten") {
        const undone = undoRephrase(state, sent);
        host.write(undone.text, undone.state);
        return;
      }
      if (!sent.trim()) return;
      const id = ++runId;
      host.write(sent, startRephrase(sent, id));
      try {
        const result = await host.call(context === undefined ? { text: sent } : { text: sent, context });
        if (!host.isAlive() || id !== runId) return;
        const now = host.read();
        const applied = applyRewrite(now.state, now.text, result.text, id);
        host.write(applied.text, applied.state);
      } catch (cause) {
        // Only the latest run may reset the box or toast; an older or cancelled failure leaves the box alone.
        if (!host.isAlive() || id !== runId) return;
        const now = host.read();
        host.write(now.text, rephraseFailed(now.state));
        host.fail(cause instanceof Error ? cause.message : "Could not tighten.");
      }
    },
    /** Makes the run in flight (if any) land nowhere: no write and no toast. Call when the box is closed or given to another draft. */
    cancel(): void {
      runId++;
    },
  };
}
