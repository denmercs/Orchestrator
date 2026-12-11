import type { ContextStatus } from "../../shared/context";
import { formatTokens, pillView, type PillTone } from "../context-pill-model";

export type PanelMessage = { role: "user" | "assistant" | "system"; text: string };
export type PanelReading = { sultiId: string | null; messages: PanelMessage[]; error: string | null };

export const EMPTY_CHAT = "No messages with Sulti yet";

// Who a message is from, as the panel labels it.
export function roleLabel(role: PanelMessage["role"]): string {
  if (role === "user") return "You";
  if (role === "assistant") return "Sulti";
  return "Factory";
}

export type BodyState =
  | { kind: "loading" }
  | { kind: "error"; text: string }
  | { kind: "empty"; text: string }
  | { kind: "messages"; messages: PanelMessage[]; error: string | null };

// What the panel body shows: loading until the first read, the messages (with any read error to show above them), else the read error inline, else the empty note.
export function bodyState(reading: PanelReading | null): BodyState {
  if (!reading) return { kind: "loading" };
  if (reading.messages.length > 0) return { kind: "messages", messages: reading.messages, error: reading.error };
  if (reading.error) return { kind: "error", text: reading.error };
  return { kind: "empty", text: EMPTY_CHAT };
}

// The reading to show after a new one arrives: a failed read (error, no messages) keeps the earlier conversation on screen with the new error above it.
export function nextReading(prev: PanelReading | null, next: PanelReading): PanelReading {
  if (!next.error || next.messages.length > 0 || !prev) return next;
  return { sultiId: next.sultiId ?? prev.sultiId, messages: prev.messages, error: next.error };
}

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

// The Slack pill: the text beside the icon (count and open/closed chevron) and the screen-reader label.
export function slackPill(unread: number, open: boolean): { text: string; label: string } {
  return { text: `${unread} ${open ? "▴" : "▾"}`, label: `Slack, ${unread} unread` };
}

// The panel's context pill reading (the view draws the dot). Unknown reads "unknown", not the shared "Context ?".
// A session with no user message yet (`started === false`) and no usage reads 0: nothing is in its context.
export function contextPill(status: ContextStatus | null): { text: string; tone: PillTone } {
  if (status && status.started === false && status.reading.used === null) {
    const { max } = status.reading;
    return { text: max === null ? "0" : `0 / ${formatTokens(max)}`, tone: "ok" };
  }
  const view = pillView(status);
  return view.tone === "unknown" ? { text: "unknown", tone: "unknown" } : { text: view.label, tone: view.tone };
}
