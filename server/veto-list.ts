// The weekly veto list: correction notes stamped in the last VETO_WINDOW_DAYS, and the veto that writes
// `vetoed:` into one. A read-and-veto view, not a gate: nothing waits on it.
import { VETO_WINDOW_DAYS, type VetoItem } from "../shared/veto-list";
import { noteId, readMemory, writeNote, type Note } from "./memory";

const STAMPS = [
  ["activated_at", "activated"],
  ["rewritten_at", "rewritten"],
  ["promoted_at", "promoted"],
] as const;

// The UTC day as `YYYY-MM-DD`: capture stamps `activated_at` from `toISOString()`, so the window must count UTC days too.
export const utcToday = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

// `YYYY-MM-DD` minus `days`, in UTC so the arithmetic has no DST gaps.
function minusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// One row per stamp inside the window (today and the 6 days before), newest first. Vetoed, expired and
// non-correction notes are left out.
export function vetoItems(repo: string, notes: Note[], today: string): VetoItem[] {
  const from = minusDays(today, VETO_WINDOW_DAYS - 1);
  const items: VetoItem[] = [];
  for (const note of notes) {
    if (note.type !== "correction" || note.status === "expired" || note.extra.vetoed) continue;
    for (const [field, kind] of STAMPS) {
      const at = note.extra[field];
      if (typeof at !== "string" || at < from || at > today) continue;
      items.push({
        repo,
        id: noteId(note),
        kind,
        category: note.category ?? "",
        area: note.area,
        phrase: note.body.split("\n")[0].trim(),
        count: note.count,
        at,
      });
    }
  }
  return items.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

// Every repo's list, newest first. A repo with no `.harness/memory/` has no items.
export function readVetoList(repos: string[], today: string): VetoItem[] {
  return repos
    .flatMap((repo) => vetoItems(repo, readMemory(repo).notes, today))
    .sort((a, b) => b.at.localeCompare(a.at) || a.repo.localeCompare(b.repo) || a.id.localeCompare(b.id));
}

// `corrections/<category>/<slug>`, each part one plain path segment, so an id can't leave the memory folder.
const CORRECTION_ID = /^corrections\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

// Writes `vetoed: <today>` into one correction note and nothing else; its status stays, since the brief and
// activation rules already skip a vetoed note. `repo` is trusted as sent: the write only reaches a correction
// note that already exists under `<repo>/.harness/memory/`, and the id is pinned to `corrections/<category>/<slug>`.
export function vetoCorrection(repo: string, id: string, today: string): { ok: boolean; error: string | null } {
  if (!CORRECTION_ID.test(id) || id.includes("..")) return { ok: false, error: `Cannot veto "${id}": not a correction note id.` };
  const note = readMemory(repo).notes.find((n) => n.type === "correction" && noteId(n) === id);
  if (!note) return { ok: false, error: `Cannot veto "${id}": no such correction note.` };
  note.extra.vetoed = today;
  writeNote(repo, note);
  return { ok: true, error: null };
}
