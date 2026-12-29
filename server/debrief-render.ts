import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkDebriefNotes, checkScenarios, type DebriefCheck } from "../shared/debrief-notes";
import { changedFiles, diffHunks, fileAt, headInfo, lineCountAt, mergeBase, resolveCommit } from "./debrief-git";
import { recordScenarios } from "./debrief-coverage";
import { driftReport } from "./debrief-drift";
import { pairExpectations, readExpectations } from "./debrief-expectations";
import { buildGraph, type Graph, type GraphFile } from "./debrief-graph";
import { debriefPage } from "./debrief-page";
import { buildReader, type Reader } from "./debrief-reader";
import type { LearningReport } from "./learning-report";

// renderDebrief (see CONTEXT.md, "Debrief renderer"): the Debrief page for one head commit, written
// outside the repo. It throws only for a caller error (an outDir in the repo, a head that isn't a
// commit); everything the notes or the base get wrong becomes a problem line on the page.
// No clock: the same inputs give the same bytes.

export type RenderDebriefInput = { worktree: string; base: string; head: string; notesFile: string; outDir: string; learned?: LearningReport | null };

// realpath of the nearest ancestor that exists, then the rest of the path put back on.
async function realTarget(path: string): Promise<string> {
  let existing = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(existing), ...rest);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path);
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

export async function insideWorktree(worktree: string, outDir: string) {
  const rel = relative(await realpath(worktree), await realTarget(outDir));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function readNotes(notesFile: string): Promise<{ raw?: unknown; problem?: string }> {
  let text: string;
  try {
    text = await readFile(notesFile, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { problem: missing ? "notes.json: file not found" : "notes.json: couldn't be read" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { problem: "notes.json: not valid JSON" };
  }
  return { raw };
}

export async function renderDebrief({ worktree, base, head, notesFile, outDir, learned }: RenderDebriefInput) {
  if (await insideWorktree(worktree, outDir)) throw new Error(`outDir ${outDir} is inside the worktree ${worktree}`);
  const headSha = await resolveCommit(worktree, head);
  if (!headSha) throw new Error(`head ${head} is not a commit in ${worktree}`);

  const problems: string[] = [];
  const info = await headInfo(worktree, head);

  const from = await mergeBase(worktree, base, headSha);
  if (!from) problems.push(`base: ${base} has no common history with head`);
  const changed = from ? await changedFiles(worktree, from, headSha) : [];
  // Scenarios need a base to know which files changed; their problems come after the notes problems.
  const recorded = from ? await recordScenarios({ worktree, head: headSha, changed }) : { scenarios: [], problems: [] };
  const { scenarios } = recorded;
  // Notes may only point at files this PR changed; with no merge base, any file at head will do.
  const pointable = from ? new Set(changed.filter((file) => file.status !== "D").map((file) => file.path)) : null;

  const files = new Map<string, number | undefined>();
  const read = await readNotes(notesFile);
  let notes = null;
  let origin: DebriefCheck["origin"] | undefined;
  if (read.problem) problems.push(read.problem);
  else {
    const names = new Set<string>();
    const raw = read.raw as { stops?: unknown; notes?: unknown } | null;
    for (const list of [raw?.stops, raw?.notes]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) if (typeof entry?.file === "string") names.add(entry.file);
    }
    for (const name of [...names].sort()) {
      if (!pointable || pointable.has(name)) files.set(name, await lineCountAt(worktree, headSha, name));
    }
    const checked = checkDebriefNotes(read.raw, (file) => files.get(file));
    problems.push(...checked.problems);
    notes = checked.notes;
    origin = checked.origin;
  }
  problems.push(...recorded.problems);
  // With nothing recorded the references pass through; the one scenarios line already says why.
  let stripped: number[] = [];
  if (notes && scenarios.length > 0) {
    const scenarioCheck = checkScenarios(notes, scenarios.map((scenario) => scenario.name), origin);
    problems.push(...scenarioCheck.problems);
    notes = scenarioCheck.notes;
    stripped = scenarioCheck.stripped;
  }

  // The code reader needs a base to diff against. A NUL byte in either side marks the file binary.
  let reader: Reader = { files: [], defs: {}, stops: [], notes: [], scenarios: [] };
  let graph: Graph | undefined;
  if (from) {
    const readerFiles = [];
    for (const { path, status } of changed) {
      const headText = status === "D" ? undefined : await fileAt(worktree, headSha, path);
      const baseText = status === "A" ? undefined : await fileAt(worktree, from, path);
      const binary = (headText ?? "").includes("\0") || (baseText ?? "").includes("\0");
      const hunks = status !== "A" && status !== "D" && !binary ? await diffHunks(worktree, from, headSha, path) : [];
      readerFiles.push({ path, status, headText, baseText, hunks, binary });
    }
    reader = buildReader({ files: readerFiles, stops: notes?.stops ?? [], notes: notes?.notes ?? [], scenarios });
    // The See it run graph reads the same files; with no merge base there is none, and the base line says why.
    const built = buildGraph(readerFiles.filter((file) => !file.binary && file.headText !== undefined) as GraphFile[], scenarios, notes?.boxes);
    graph = built.graph;
    problems.push(...built.problems);
  }

  const paired = pairExpectations(await readExpectations(worktree), notes?.built ?? [], stripped);
  problems.push(...paired.problems);
  const page = debriefPage({
    summary: notes?.summary ?? null,
    branch: info.branch,
    base,
    sha: info.sha,
    date: info.date,
    files: changed,
    drift: await driftReport(worktree, from, headSha, changed),
    expectations: paired.report,
    problems,
    notes,
    reader,
    graph,
    learned,
  });
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, "debrief.html");
  await writeFile(file, page);
  return { file, problems };
}
