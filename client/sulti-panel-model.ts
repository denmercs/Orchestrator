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
