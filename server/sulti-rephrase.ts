// Rephrase for the Sulti panel: one Haiku completion with no tools, MCP servers or session (see `claudeCli`), so it can never reach Slack or Sulti.
import type { Ask } from "./claude-cli";

export const REPHRASE_TIMEOUT_MS = 30_000;

export const REPHRASE_SYSTEM =
  "You rewrite a short message so it is shorter and clearer, keeping the writer's voice and tone, its meaning, language and any names, numbers and links. " +
  "Reply with only the rewritten message: no quotes, no preface, no explanation. " +
  "If background context is given, use it only to understand the message; do not rewrite, quote or answer it.";

export function rephrasePrompt(text: string, context?: string): string {
  const background = context?.trim();
  const card = background ? `<context>\n${background}\n</context>\nThe context above is background only; do not rewrite it.\n\n` : "";
  return `${card}<message>\n${text}\n</message>\nRewrite the message.`;
}

export function createRephrase(ask: Ask) {
  return async ({ text, context }: { text: string; context?: string }): Promise<string> => {
    if (!text.trim()) throw new Error("Nothing to rephrase.");
    const reply = (await ask(REPHRASE_SYSTEM, rephrasePrompt(text, context))).text.trim();
    if (!reply) throw new Error("Rephrase returned an empty reply.");
    return reply;
  };
}
