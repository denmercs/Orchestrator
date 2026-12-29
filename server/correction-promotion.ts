// Promotes a correction that keeps coming back into a check: a todo story that adds the type, test, lint rule or
// Review checklist line, filed once, and when that story merges the correction leaves memory with a pointer to it.
import { writeFileSync } from "node:fs";
import { readStoryFiles } from "./harness-layout";
import { phaseDirs, type Initiative } from "./initiative-loop/common";
import { noteId, readMemory, writeNote, type Note } from "./memory";
import { nextStoryFile } from "./phase-acceptance";
import { repoLint } from "./repo-pipeline";

// A correction becomes a story after this many mentions.
export const PROMOTE_AT = 5;
// At most this many promotion stories per merge, like acceptance gap stories; the rest wait for the next merge.
const MAX_PROMOTIONS = 5;

export type CheckForm = "type" | "test" | "lint" | "review";

const num = (value: Note["extra"][string] | undefined) => (typeof value === "string" ? Number(value) || 0 : 0);
const phraseOf = (note: Note) => note.body.split("\n").find((line) => line.trim() !== "")?.trim() ?? note.slug;

// Active, mentioned often enough, never failed while loaded (nothing writes `failures` yet, so absent is 0),
// not vetoed and not already given a story.
export function promotable(note: Note): boolean {
  return (
    note.type === "correction" &&
    note.status === "active" &&
    note.count >= PROMOTE_AT &&
    num(note.extra.failures) === 0 &&
    !note.extra.vetoed &&
    !note.extra.promotion_story
  );
}

// The one check that fits a category. Conventions and boundaries are lint rules only where the repo has a lint command.
export function checkForm(category: string | null, lint: string | null): CheckForm {
  switch (category) {
    case "types":
      return "type";
    case "testing":
    case "error-handling":
    case "ci-env":
    case "security":
      return "test";
    case "conventions":
    case "boundaries":
      return lint ? "lint" : "test";
    default:
      return "review";
  }
}

const FORM_GOAL: Record<CheckForm, (lint: string | null) => string> = {
  type: () => "Encode it in the types: change a type or signature so that code which repeats the mistake fails `npm run typecheck`.",
  test: () => "Add a test that fails when the mistake is made, and passes once it is fixed. Show it failing against the mistake first.",
  lint: (lint) => `Add a lint rule that flags the mistake, so \`${lint}\` fails on it. Show the rule firing on an example of the mistake.`,
  review: () => "Add one line to the Review checklist the repo's Review step reads, so a reviewer looks for it.",
};

// The story that promotes `note`: its title and, given the id the phase assigns, its file text.
export function promotionStory(note: Note, form: CheckForm, lint: string | null): { title: string; text: (id: string) => string } {
  const phrase = phraseOf(note);
  const title = `Check for: ${phrase}`.replace(/\n/g, " ");
  const evidence = note.evidence.length > 0 ? `Seen in:\n${note.evidence.map((e) => `- ${e}`).join("\n")}\n\n` : "";
  const text = (id: string) =>
    [
      `---\nid: ${id}\ntitle: ${title}\nstatus: todo\ndiscovered_from: corrections/${note.category}/${note.slug}\n---`,
      `## Goal\n\nThe correction "${phrase}" has come back ${note.count} times. Stop relying on a reminder and turn it into a check.\n\n${FORM_GOAL[form](lint)}\n\n${evidence}When this story merges, the correction is retired from memory and points at this check.`,
    ].join("\n\n") + "\n";
  return { title, text };
}

// Files a todo story in `phaseDir` for each promotable correction, most-repeated first, and returns the new story ids.
// The story is written before the note is stamped, so a crash between the two leaves a story the next run finds
// by its `discovered_from` and stamps, rather than a second story.
export function promoteCorrections({ init, phaseDir, today = new Date().toISOString().slice(0, 10) }: { init: Initiative; phaseDir: string; today?: string }): string[] {
  const lint = repoLint(init.root);
  const stories = phaseDirs(init).flatMap((dir) => readStoryFiles(dir));
  const picked = readMemory(init.root).notes.filter(promotable).sort((a, b) => b.count - a.count || noteId(a).localeCompare(noteId(b)));
  const filed: string[] = [];
  const stamp = (note: Note, story: string) => {
    note.extra.promotion_story = story;
    note.extra.promoted_at = today;
    writeNote(init.root, note);
  };
  for (const note of picked) {
    // One note that can't be filed or stamped must not block the ones after it.
    try {
      const earlier = stories.find((s) => s.meta.discovered_from === noteId(note));
      if (earlier) {
        stamp(note, earlier.id);
        continue;
      }
      if (filed.length >= MAX_PROMOTIONS) break;
      const story = promotionStory(note, checkForm(note.category, lint), lint);
      const next = nextStoryFile(init, phaseDir, story.title);
      writeFileSync(next.path, story.text(next.id), "utf8");
      filed.push(next.id);
      stamp(note, next.id);
    } catch (err) {
      console.warn(`promotion of ${noteId(note)} failed: ${err instanceof Error ? err.message : err}`);
    }
  }
  return filed;
}

const CORRECTION_ID = /^corrections\/[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

// A promotion story merged: the correction it came from leaves memory (`superseded`) pointing at the PR that added the
// check. Only a `corrections/<category>/<slug>` id counts; anything else, or a note that is gone, changes nothing.
export function retirePromotion(root: string, discoveredFrom: string | undefined, prUrl: string): boolean {
  if (!discoveredFrom || !CORRECTION_ID.test(discoveredFrom)) return false;
  const note = readMemory(root).notes.find((n) => n.type === "correction" && noteId(n) === discoveredFrom);
  if (!note) return false;
  note.status = "superseded";
  note.extra.promoted_to = prUrl;
  writeNote(root, note);
  return true;
}
