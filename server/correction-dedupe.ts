// The pure rules behind correction capture: when a candidate activates, which candidates a full area expires, and
// which model answer counts as a match. No fs and no model, so they test without a repo.
import type { ObservationSource } from "./corrections";
import type { Note } from "./memory";

// Sources a tool or a reviewer produced, not a judgement call: two of them are enough to activate.
export const MECHANICAL_SOURCES: ObservationSource[] = ["finding", "ci-check", "review-finding"];

// A frontmatter value that holds one string or a list, as a list.
export const asList = (value: string | string[] | undefined): string[] => (Array.isArray(value) ? value : value ? [value] : []);

export function shouldActivate(note: Note): boolean {
  if (note.status !== "candidate" || note.extra.vetoed) return false;
  if (note.count >= 3) return true;
  const sources = asList(note.extra.sources);
  return note.count >= 2 && sources.every((s) => (MECHANICAL_SOURCES as string[]).includes(s));
}

// Turns a candidate that qualifies into an `active` note and stamps `activated_at` for the veto list.
export function activate(note: Note, date: string): void {
  if (!shouldActivate(note)) return;
  note.status = "active";
  note.extra.activated_at = date;
}

// Returns the candidates to expire so at most `cap` remain in `area` (null is its own bucket): the lowest count first,
// then the oldest `verified_at`, then the id. Active notes do not count.
export function pruneCandidates(notes: Note[], area: string | null, cap = 5): Note[] {
  const candidates = notes.filter((n) => n.type === "correction" && n.status === "candidate" && n.area === area);
  const excess = candidates.length - cap;
  if (excess <= 0) return [];
  const order = (a: Note, b: Note) =>
    a.count - b.count || (a.verified_at ?? "").localeCompare(b.verified_at ?? "") || a.slug.localeCompare(b.slug);
  return candidates.sort(order).slice(0, excess);
}

export type MatchBucket = { category: string; area: string | null; phrases: string[]; existing: string[] };

// Keyed by `category|area|phrase`; a value is an existing phrase of the same bucket, or null for no match.
export type Match = (buckets: MatchBucket[]) => Promise<{ matches: Record<string, string | null>; costUsd: number }>;

export const matchKey = (category: string, area: string | null, phrase: string) => `${category}|${area ?? ""}|${phrase}`;

// A model answer counts only when it names an existing phrase of this bucket.
export function pickMatch(bucket: MatchBucket, answer: unknown): string | null {
  return typeof answer === "string" && bucket.existing.includes(answer) ? answer : null;
}
