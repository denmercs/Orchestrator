// The default cheap-model classifier: the one-shot model from ask.ts (Claude Haiku unless ~/.orchestrator/ask.json names another).
import { defaultAsk } from "./ask";
import type { Ask } from "./claude-cli";
import type { Classify } from "./corrections";
import { type Match, matchKey } from "./correction-dedupe";
import { CORRECTION_CATEGORIES } from "./memory";

function systemPrompt(areas: string[], phrases: Record<string, string[]>): string {
  const vocabulary = Object.entries(phrases)
    .filter(([, list]) => list.length > 0)
    .map(([category, list]) => `- ${category}: ${list.map((p) => JSON.stringify(p)).join(", ")}`);
  return [
    "You file observations about things that went wrong in a software project into a fixed set of correction categories.",
    `Categories (use exactly one per observation): ${CORRECTION_CATEGORIES.join(", ")}.`,
    `Areas (use exactly one id, or null if none fits): ${areas.length ? areas.join(", ") : "(none)"}.`,
    "For each observation write a short canonical phrase (a lowercase verb-first phrase of at most 80 characters, with no file names or line numbers). Reuse an existing phrase verbatim when it means the same thing.",
    vocabulary.length ? `Phrases already used per category:\n${vocabulary.join("\n")}` : "No phrases are in use yet.",
    'Answer with JSON only, no prose and no code fence, in this shape: {"filings":[{"id":"<observation id>","category":"<category>","area":"<area id or null>","phrase":"<phrase>"}]}',
  ].join("\n\n");
}

export const unfence = (text: string) => text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

export function haikuClassifier(ask: Ask = defaultAsk()): Classify {
  return async (batch, context) => {
    const { text, costUsd } = await ask(
      systemPrompt(context.areas, context.phrases),
      batch.map((o) => `[${o.id}] ${o.text}`).join("\n"),
    );
    let parsed: { filings?: unknown };
    try {
      parsed = JSON.parse(unfence(text));
    } catch {
      // The call was billed even though its text is unusable, so the error carries the cost.
      throw Object.assign(new Error(`Haiku reply was not valid JSON: ${text.slice(0, 300)}`), { costUsd });
    }
    const list = Array.isArray(parsed.filings) ? parsed.filings : [];
    const filings = list.flatMap((entry: { id?: unknown; category?: unknown; area?: unknown; phrase?: unknown }) =>
      typeof entry?.id === "string" && entry.id && typeof entry.phrase === "string" && entry.phrase
        ? [{ id: entry.id, category: String(entry.category ?? ""), area: typeof entry.area === "string" ? entry.area : null, phrase: entry.phrase }]
        : [],
    );
    return { filings, costUsd };
  };
}

const MATCH_SYSTEM = [
  "You merge near-duplicate correction phrases for a software project. Each bucket has a category, an area, new phrases and existing phrases.",
  "For each new phrase, answer with the one existing phrase of the same bucket that means the same thing, copied verbatim, or null when none does. Never answer with a phrase from another bucket.",
  'Answer with JSON only, no prose and no code fence, in this shape: {"matches":[{"category":"<category>","area":"<area id or null>","phrase":"<new phrase>","match":"<existing phrase or null>"}]}',
].join("\n\n");

// The model may write a no-area bucket as the string "null" (the reply shape quotes it) or leave it empty.
const areaOf = (value: unknown): string | null => (typeof value === "string" && value !== "" && value !== "null" ? value : null);

export function haikuMatcher(ask: Ask = defaultAsk()): Match {
  return async (buckets) => {
    const prompt = buckets
      .map((b) => `category: ${b.category}\narea: ${b.area ?? "null"}\nnew: ${b.phrases.map((p) => JSON.stringify(p)).join(", ")}\nexisting: ${b.existing.map((p) => JSON.stringify(p)).join(", ")}`)
      .join("\n\n");
    const { text, costUsd } = await ask(MATCH_SYSTEM, prompt);
    let parsed: { matches?: unknown };
    try {
      parsed = JSON.parse(unfence(text));
    } catch {
      throw Object.assign(new Error(`Haiku reply was not valid JSON: ${text.slice(0, 300)}`), { costUsd });
    }
    const list = Array.isArray(parsed.matches) ? parsed.matches : [];
    const matches: Record<string, string | null> = {};
    for (const entry of list as { category?: unknown; area?: unknown; phrase?: unknown; match?: unknown }[]) {
      if (typeof entry?.category !== "string" || typeof entry.phrase !== "string" || !entry.phrase) continue;
      matches[matchKey(entry.category, areaOf(entry.area), entry.phrase)] = typeof entry.match === "string" ? entry.match : null;
    }
    return { matches, costUsd };
  };
}
