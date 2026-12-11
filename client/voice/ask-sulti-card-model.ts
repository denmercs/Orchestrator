import type { SlackItem } from "../../shared/slack-drawer";
import { whereLine } from "../slack-drawer-model";

/** A Slack item the user pinned above the text box with "Ask Sulti". */
export interface SultiCard {
  from: string;
  where: string;
  summary: string;
  permalink?: string;
}

export function cardFromItem(item: SlackItem): SultiCard {
  return { from: item.from, where: whereLine(item), summary: item.summary, permalink: item.permalink };
}

/** The text sent to Sulti: the card lines (empty ones left out), a blank line, then what the user typed. */
export function sentText(card: SultiCard | null, typed: string): string {
  if (!card) return typed;
  const lines = [`Slack item: ${card.from}, ${card.where}`, card.summary, card.permalink ?? ""].filter((line) => line.trim() !== "");
  const head = lines.join("\n");
  return typed.trim() ? `${head}\n\n${typed}` : head;
}

/** Send is enabled with typed text or a card, while no send is in flight. */
export function canSendWith(text: string, card: SultiCard | null, busy: boolean): boolean {
  return !busy && (text.trim().length > 0 || card !== null);
}
