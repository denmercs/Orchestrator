export const DEFAULT_FEATURE_MAP = "docs/feature-map.md";

export type FeatureRow = {
  id: string;
  behavior: string;
  proof: string;
  specFile?: string;
  runtime?: true;
};

/** The spec file a proof names: a path, or the part before ` > ` of a test id. Runtime proofs have none. */
export function specFileOf(proof: string): string | undefined {
  const bare = proof.trim().replace(/^`+|`+$/g, "").trim();
  if (/^runtime:/i.test(bare)) return undefined;
  const file = bare.split(" > ")[0].replace(/^`+|`+$/g, "").trim();
  return file || undefined;
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

/** Parse the `| ID | Behavior | Proof |` table. The header row is required; the separator row is skipped. */
export function parseFeatureMap(text: string): FeatureRow[] {
  const rows: FeatureRow[] = [];
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) {
      if (inTable) break; // the map table ended; later tables are not rows
      continue;
    }
    const c = cells(line);
    if (!inTable) {
      inTable = c[0]?.toLowerCase() === "id" && c[1]?.toLowerCase() === "behavior" && c[2]?.toLowerCase() === "proof";
      continue;
    }
    if (c.every((x) => /^:?-+:?$/.test(x))) continue;
    const [id, behavior, proof] = c;
    if (!id || !proof) continue;
    const row: FeatureRow = { id, behavior: behavior ?? "", proof };
    const specFile = specFileOf(proof);
    if (specFile) row.specFile = specFile;
    else row.runtime = true;
    rows.push(row);
  }
  return rows;
}

/** The ids of every card line (`**Feature:** `<id>``, or `**Feature**: `<id>``) in the `## Plan` section of a state.md text. */
export function planFeatureIds(state: string): string[] {
  const card = /^[ \t]*(?:[-*][ \t]+)?\*\*Feature(?::\*\*|\*\*:)[ \t]*`([^`\s|]+)`/gm;
  return [...planSection(state).matchAll(card)].map((m) => m[1]);
}

// Local copy of the `## Plan` reader: story-method.ts pulls in the plugin runtime, which a pure parser must not load.
function planSection(state: string): string {
  return /^##\s+Plan\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(state)?.[1] ?? "";
}

export type FeatureVerdict = { status: "pass" | "fail"; reasons: string[] };

/**
 * Check the story's card ids against the map. `rows` is null when the map file is missing; `exists` says whether a
 * spec file is in the worktree; `ui` is whether the story is a UI story. No ids means no verdict.
 */
export function checkFeatureMap(
  rows: FeatureRow[] | null,
  ids: string[],
  { exists, ui }: { exists: (specFile: string) => boolean; ui: boolean },
): FeatureVerdict | undefined {
  if (ids.length === 0) return undefined;
  if (!rows) return { status: "fail", reasons: [`the feature map file is missing: add it with a row for ${ids.join(", ")}`] };
  const reasons: string[] = [];
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (!row) reasons.push(`the feature map has no row for \`${id}\``);
    else if (row.runtime && !ui) reasons.push(`\`${id}\` has only a runtime proof, but this is not a UI story: add a spec file`);
  }
  for (const row of rows) {
    if (row.specFile && !exists(row.specFile)) reasons.push(`\`${row.id}\` names \`${row.specFile}\`, which does not exist`);
  }
  return { status: reasons.length ? "fail" : "pass", reasons };
}

// Implement: add or update the map rows for the plan's card ids. Empty when the story has no ids.
export function featureMapImplementLine(map: { path: string; ids: string[] } | undefined): string {
  if (!map || map.ids.length === 0) return "";
  return `Feature map: add or update rows in \`${map.path}\` for ${map.ids.map((id) => `\`${id}\``).join(", ")} (ID, behavior, proof: a spec file or \`file > test name\`, or \`runtime: <journey>\` on a UI story). If the file is missing, create the file with the \`| ID | Behavior | Proof |\` header first.`;
}

// Review: one blocking line when the code check failed. Empty for pass or no verdict.
export function featureMapReviewLine(verdict: FeatureVerdict | undefined): string {
  if (!verdict || verdict.status !== "fail") return "";
  return `Feature map check failed: add one \`blocking:\` line naming these reasons: ${verdict.reasons.join("; ")}.`;
}
