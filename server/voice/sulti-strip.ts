// The Sulti strip's server logic, kept apart from Paseo so it can be unit-tested.
import { SYSTEM_TAG } from "../factory-manager";
import { DASHBOARD_ROUTER, type RouteResult } from "./sulti-router";

export type StripEntry = { item?: { type?: string; text?: unknown }; timestamp?: string };

export type LatestReply = { text: string; at: string | null };

// The last line the sidebar should surface: newest assistant reply or factory `[system]` steer.
// Other user messages and tool calls are skipped. Null when none.
function stripLine(item: StripEntry["item"]): string | null {
  if (typeof item?.text !== "string") return null;
  if (item.type === "assistant_message") return item.text;
  if (item.type === "user_message" && item.text.startsWith(SYSTEM_TAG)) return item.text;
  return null;
}

export function latestReply(entries: readonly StripEntry[]): LatestReply | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const text = stripLine(entries[i].item);
    if (text) return { text, at: entries[i].timestamp ?? null };
  }
  return null;
}

export type ChatMessage = { role: "user" | "assistant" | "system"; text: string };

export const CHAT_LIMIT = 50;
export const CHAT_TEXT_MAX = 4000;

// The conversation for the Sulti panel: user and assistant messages plus `[system]` factory steers (role system), oldest
// first, the last `limit` only, each text cut at CHAT_TEXT_MAX with "…". Tool calls and other items are dropped.
export function chatMessages(entries: readonly StripEntry[], limit = CHAT_LIMIT): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const { item } of entries) {
    if (typeof item?.text !== "string") continue;
    let role: ChatMessage["role"];
    if (item.type === "assistant_message") role = "assistant";
    else if (item.type === "user_message") role = item.text.startsWith(SYSTEM_TAG) ? "system" : "user";
    else continue;
    const text = item.text.length > CHAT_TEXT_MAX ? `${item.text.slice(0, CHAT_TEXT_MAX)}…` : item.text;
    messages.push({ role, text });
  }
  return messages.slice(-limit);
}

export type StripMessages = { sultiId: string | null; messages: ChatMessage[]; error: string | null };

export type StripRead = { sultiId: string | null; reply: string | null; at: string | null; error: string | null };

export type SultiStripPorts = {
  sulti: () => Promise<string>;
  timeline: (sultiId: string) => Promise<readonly StripEntry[]>;
  route: (routerId: string, text: string, signal?: AbortSignal, opts?: { typed?: boolean }) => Promise<RouteResult>;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSultiStrip(ports: SultiStripPorts) {
  return {
    /** The Sulti session's latest reply. Never throws: a failure comes back as the error text. */
    async read(): Promise<StripRead> {
      let sultiId: string;
      try {
        sultiId = await ports.sulti();
      } catch (error) {
        return { sultiId: null, reply: null, at: null, error: errorText(error) };
      }
      try {
        const reply = latestReply(await ports.timeline(sultiId));
        return { sultiId, reply: reply?.text ?? null, at: reply?.at ?? null, error: null };
      } catch (error) {
        return { sultiId, reply: null, at: null, error: errorText(error) };
      }
    },
    /** The Sulti session's conversation for the panel. Never throws: a failure comes back as the error text. */
    async messages(): Promise<StripMessages> {
      let sultiId: string;
      try {
        sultiId = await ports.sulti();
      } catch (error) {
        return { sultiId: null, messages: [], error: errorText(error) };
      }
      try {
        return { sultiId, messages: chatMessages(await ports.timeline(sultiId)), error: null };
      } catch (error) {
        return { sultiId, messages: [], error: errorText(error) };
      }
    },
    /** Typed text goes through the Sulti router as the dashboard's own router. Blank text is rejected. */
    async send(text: string): Promise<RouteResult> {
      if (!text.trim()) throw new Error("Nothing to send.");
      return ports.route(DASHBOARD_ROUTER, text, undefined, { typed: true });
    },
  };
}
