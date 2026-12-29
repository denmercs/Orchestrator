import { z } from "zod";

// The Debrief notes file (see CONTEXT.md, "Debrief renderer"): what the Debrief agent writes and
// `renderDebrief` reads. Pure, so Phase 2 can reuse the schema and the check on either side.

const where = { file: z.string().min(1), line: z.number().int().min(1) };

export const debriefStop = z.object({ ...where, why: z.string().min(1) });

export const debriefNote = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("decision"), ...where, text: z.string().min(1), rejected: z.string().min(1), scenario: z.string().min(1).optional() }),
  z.object({ kind: z.literal("watch"), ...where, text: z.string().min(1), scenario: z.string().min(1).optional() }),
  z.object({ kind: z.literal("note"), ...where, text: z.string().min(1), scenario: z.string().min(1).optional() }),
]);

export const debriefBox = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  scenario: z.string().min(1).optional(),
});

export const debriefBuilt = z.object({
  text: z.string().min(1),
  file: z.string().min(1).optional(),
  match: z.enum(["match", "differs"]),
  scenario: z.string().min(1).optional(),
});

export const MAX_STOPS = 5;

export const debriefNotes = z.object({
  version: z.literal(1),
  summary: z.string(),
  stops: z.array(debriefStop).max(MAX_STOPS),
  notes: z.array(debriefNote),
  boxes: z.array(debriefBox),
  built: z.array(debriefBuilt),
});

export type DebriefNotes = z.infer<typeof debriefNotes>;

export const DEBRIEF_NOTES_FORMAT = [
  "Write notes.json as one JSON object:",
  '{ "version": 1, "summary": string, "stops": [...], "notes": [...], "boxes": [...], "built": [...] }',
  "- summary: two or three plain sentences on what changed for the user.",
  "- stops: the places to read first, at most 5, each { file, line, why }.",
  '- notes: each { kind: "decision" | "watch" | "note", file, line, text, scenario? }. A decision also needs `rejected`: what you did not do, and why. A note may add `scenario` (`describe > test`): the test that shows it.',
  "- boxes: each { id, label, scenario? }. A box id must be one the page draws: `<path>#<name>` for a function, `<path>:<line>` for a branch. An unknown id is dropped with a problem.",
  "- scenario: the name of a test that proves the box, written `describe > test`.",
  '- built: each { text, file?, match, scenario? }, one line per thing you built, in the order of the expectation lines.',
  '- match: "match" when it is what the expectation line said, "differs" when it is not. A "differs" row needs a `scenario` (`describe > test`) naming where the difference shows.',
  "All paths are relative to the repo root. Every file must be changed in this PR, and every line must exist at the head commit.",
].join("\n");

// `origin` holds, for each kept note and built row, its index in the raw notes.json, so later checks can name the entry the reader wrote.
export type DebriefCheck = { notes: DebriefNotes | null; problems: string[]; origin: { notes: number[]; built: number[] } };

const issue = (error: z.ZodError) => {
  const first = error.issues[0];
  return first ? `${first.path.join(".") || "value"}: ${first.message}` : "invalid";
};

// Parses the top level loosely, then each entry on its own, so one bad entry is dropped with one
// problem line and the rest stays. `lineCount` says how long a file is at the head commit, or
// undefined when the file isn't changed in this PR (or isn't there). Scenario names pass through unchecked; box ids are checked later by the graph (`server/debrief-graph.ts`), which drops an id the page does not draw.
export function checkDebriefNotes(raw: unknown, lineCount: (file: string) => number | undefined): DebriefCheck {
  const top = z
    .object({
      version: z.literal(1),
      summary: z.string(),
      stops: z.array(z.unknown()),
      notes: z.array(z.unknown()),
      boxes: z.array(z.unknown()),
      built: z.array(z.unknown()),
    })
    .safeParse(raw);
  if (!top.success) return { notes: null, problems: [`notes.json: ${issue(top.error)}`], origin: { notes: [], built: [] } };

  const problems: string[] = [];
  const origin = { notes: [] as number[], built: [] as number[] };
  const keep = <T extends { file: string; line: number }>(name: string, schema: z.ZodType<T>, entries: unknown[], kept: T[] = [], from?: number[]) => {
    entries.forEach((entry, i) => {
      const parsed = schema.safeParse(entry);
      if (!parsed.success) {
        problems.push(`${name}[${i}]: ${issue(parsed.error)}`);
        return;
      }
      const { file, line } = parsed.data;
      const count = lineCount(file);
      if (count === undefined) {
        problems.push(`${name}[${i}]: ${file} is not changed in this PR`);
        return;
      }
      if (line > count) {
        problems.push(`${name}[${i}]: ${file} has ${count} lines, not ${line}`);
        return;
      }
      kept.push(parsed.data);
      from?.push(i);
    });
    return kept;
  };
  const plain = <T>(name: string, schema: z.ZodType<T>, entries: unknown[], from?: number[]) =>
    entries.flatMap((entry, i) => {
      const parsed = schema.safeParse(entry);
      if (parsed.success) {
        from?.push(i);
        return [parsed.data];
      }
      problems.push(`${name}[${i}]: ${issue(parsed.error)}`);
      return [];
    });

  let stops = top.data.stops;
  if (stops.length > MAX_STOPS) {
    problems.push(`stops: ${stops.length} given, kept the first ${MAX_STOPS}`);
    stops = stops.slice(0, MAX_STOPS);
  }
  return {
    notes: {
      version: 1,
      summary: top.data.summary,
      stops: keep("stops", debriefStop, stops),
      notes: keep("notes", debriefNote, top.data.notes, [], origin.notes),
      boxes: plain("boxes", debriefBox, top.data.boxes),
      built: plain("built", debriefBuilt, top.data.built, origin.built),
    },
    problems,
    origin,
  };
}

// Checks scenario refs against the test names recorded for this PR. A note naming an unknown scenario is
// dropped; a built row keeps its place but loses the ref, and its index goes in `stripped` so the
// "differs but names no scenario" line isn't added on top. `origin` maps kept entries back to their place in
// notes.json for the problem lines. Boxes pass through unchecked.
export function checkScenarios(
  notes: DebriefNotes,
  names: Iterable<string>,
  origin?: DebriefCheck["origin"],
): { notes: DebriefNotes; problems: string[]; stripped: number[] } {
  const known = new Set(names);
  const problems: string[] = [];
  const stripped: number[] = [];
  const kept = notes.notes.filter((note, i) => {
    if (!note.scenario || known.has(note.scenario)) return true;
    problems.push(`notes[${origin?.notes[i] ?? i}]: scenario "${note.scenario}" is not a test in this PR`);
    return false;
  });
  const built = notes.built.map((row, i) => {
    if (!row.scenario || known.has(row.scenario)) return row;
    problems.push(`built[${origin?.built[i] ?? i}]: scenario "${row.scenario}" is not a test in this PR, so the row names no scenario`);
    stripped.push(i);
    const { scenario: _gone, ...rest } = row;
    return rest;
  });
  return { notes: { ...notes, notes: kept, built }, problems, stripped };
}
