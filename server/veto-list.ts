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

// Corrections carry every stamp; a fact or decision only ever carries `rewritten_at` (a model rewrite), so
// that is the one stamp read from them.
const stampsFor = (note: Note) => (note.type === "correction" ? STAMPS : STAMPS.filter(([field]) => field === "rewritten_at"));

// One row per stamp inside the window (today and the 6 days before), newest first. Vetoed and expired notes are
// left out, and so are area notes and facts or decisions the model has not rewritten.
export function vetoItems(repo: string, notes: Note[], today: string): VetoItem[] {
  const from = minusDays(today, VETO_WINDOW_DAYS - 1);
  const items: VetoItem[] = [];
  for (const note of notes) {
    if (note.type === "area" || note.status === "expired" || note.extra.vetoed) continue;
    for (const [field, kind] of stampsFor(note)) {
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

// `corrections/<category>/<slug>`, `notes/<slug>` or `decisions/<slug>`, each part one plain path segment, so an
// id can't leave the memory folder.
const CORRECTION_ID = /^(?:corrections\/[A-Za-z0-9][\w.-]*|notes|decisions)\/[A-Za-z0-9][\w.-]*$/;

// Writes `vetoed: <today>` into one correction note, or a fact or decision the model rewrote, and nothing else; its status stays, since the brief and
// activation rules already skip a vetoed note. `repo` is trusted as sent: the write only reaches a note that
// already exists under `<repo>/.harness/memory/`, and the id is pinned to the three shapes above.
export function vetoCorrection(repo: string, id: string, today: string): { ok: boolean; error: string | null } {
  if (!CORRECTION_ID.test(id) || id.includes("..")) return { ok: false, error: `Cannot veto "${id}": not a vetoable note id.` };
  const note = readMemory(repo).notes.find((n) => noteId(n) === id && (n.type === "correction" || (n.type !== "area" && n.extra.rewritten_at)));
  if (!note) return { ok: false, error: `Cannot veto "${id}": no such correction or rewritten note.` };
  note.extra.vetoed = today;
  writeNote(repo, note);
  return { ok: true, error: null };
}
