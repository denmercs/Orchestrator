import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DebriefNotes } from "../shared/debrief-notes";

// Expectations (see CONTEXT.md, "Debrief renderer"): the lines saved at plan approval, read from disk,
// paired by position with the notes' `built` rows. The script pairs; the agent's `match` is the verdict.

type Built = DebriefNotes["built"][number];
export type ExpectationRow = { expected: string | null; built: Built | null };
export type ExpectationsReport = { saved: boolean; rows: ExpectationRow[] };

// Non-blank lines, a leading `- `, `* ` or `1. ` marker stripped; null when there is no file.
export async function readExpectations(cwd: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(join(cwd, ".harness", "debrief", "expectations.md"), "utf8");
  } catch {
    return null;
  }
  return text
    .split("\n")
    .map((line) => line.trim().replace(/^(?:[-*]|\d+\.)\s+/, "").trim())
    .filter(Boolean);
}

export function pairExpectations(lines: string[] | null, built: Built[], stripped: number[] = []): { report: ExpectationsReport; problems: string[] } {
  const problems: string[] = [];
  built.forEach((row, i) => {
    if (row.match === "differs" && !row.scenario && !stripped.includes(i)) problems.push(`built[${i}]: differs but names no scenario`);
  });
  if (!lines) return { report: { saved: false, rows: [] }, problems };
  const rows: ExpectationRow[] = [];
  for (let i = 0; i < Math.max(lines.length, built.length); i++) {
    const expected = lines[i] ?? null;
    const row = built[i] ?? null;
    if (expected !== null && !row) problems.push(`expectations[${i}]: nothing built for "${expected}"`);
    rows.push({ expected, built: row });
  }
  return { report: { saved: true, rows }, problems };
}
