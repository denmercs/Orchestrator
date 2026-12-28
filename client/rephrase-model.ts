// Tighten for the Slack reply box: the draft's Rephrase state and the pill it shows. No React here; useRephrase drives it.

// Tighten (the user-facing name; the code keeps Rephrase): idle, busy (remembers the text that was sent), or rewritten (remembers the original for Undo).
export type RephraseState =
  | { kind: "idle" }
  | { kind: "busy"; sent: string; id: number }
  | { kind: "rewritten"; original: string; rewrite: string; id: number };

export const IDLE_REPHRASE: RephraseState = { kind: "idle" };

// Each run carries an id so a late reply from an earlier run can't land on a newer one.
export function startRephrase(text: string, id: number): RephraseState {
  return { kind: "busy", sent: text, id };
}

// The rewrite lands only for the same run and only if the box still holds what was sent; otherwise the user's newer edit wins and the rewrite is dropped.
export function applyRewrite(state: RephraseState, current: string, rewrite: string, id: number): { state: RephraseState; text: string } {
  if ((state.kind === "busy" || state.kind === "rewritten") && state.id !== id) return { state, text: current };
  if (state.kind !== "busy" || state.sent !== current) return { state: IDLE_REPHRASE, text: current };
  return { state: { kind: "rewritten", original: state.sent, rewrite, id }, text: rewrite };
}

export function undoRephrase(state: RephraseState, current: string): { state: RephraseState; text: string } {
  if (state.kind !== "rewritten") return { state, text: current };
  return { state: IDLE_REPHRASE, text: state.original };
}

// Any edit that differs from the rewrite makes Undo stale. A busy run is left alone; applyRewrite drops it if stale.
export function editText(state: RephraseState, text: string): RephraseState {
  return state.kind === "rewritten" && text !== state.rewrite ? IDLE_REPHRASE : state;
}

export function rephraseFailed(_state: RephraseState): RephraseState {
  return IDLE_REPHRASE;
}

export function rephrasePill(state: RephraseState, text: string): { label: string; disabled: boolean } {
  if (state.kind === "busy") return { label: "Tightening…", disabled: true };
  if (state.kind === "rewritten") return { label: "↶ Undo", disabled: false };
  return { label: "✎ Tighten", disabled: text.trim().length === 0 };
}

// The screen-reader label for the Tighten pill; `noun` is what gets tightened.
export function rephraseA11y(state: RephraseState, noun: "message" | "reply"): string {
  return state.kind === "rewritten" ? "Undo tightening" : `Tighten ${noun}`;
}
