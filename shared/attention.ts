// The Attention list: what a person should look at, from facts that survive after the fact. Pure: no clock, no files.
import { PLAIN_CAUSE, type BlockCause } from "./block-cause";
import type { ActivityEntry } from "./control-room";

export type AttentionKind = "blocked" | "alert" | "over-cap" | "scope" | "untested" | "advisor";

/** Most urgent first. */
export const ORDER: AttentionKind[] = ["blocked", "alert", "over-cap", "scope", "untested", "advisor"];

export type AttentionItem = {
  story: { repo: string; initiative: string; id: string; title: string };
  kind: AttentionKind;
  /** Plain words, e.g. "blocked: the same tests keep failing". */
  reason: string;
  /** Page address without the token prefix. */
  link: string;
  /** ISO time it happened. */
  at: string;
};

/** The facts about one story. The collector fills them from frontmatter, the activity log, Verify runs and the coverage snapshot. */
export type AttentionStory = {
  repo: string;
  initiative: string;
  id: string;
  title: string;
  status: string;
  blockCause: BlockCause | null;
  blockedAt: string | null;
  mergedAt: string | null;
  /** This story's activity lines, decision lines included. */
  activity: ActivityEntry[];
  /** Latest Verify run: when it ran and the files outside the story's scope. */
  verify: { at: string; outOfScope: string[] } | null;
  /** Coverage snapshot: when it was written and how many changed lines are untested. */
  coverage: { at: string; untestedChanged: number } | null;
};

const storyLink = (s: AttentionStory) =>
  `/story/${encodeURIComponent(s.id)}?repo=${encodeURIComponent(s.repo)}&initiative=${encodeURIComponent(s.initiative)}`;

const atOrAfter = (at: string, since: number) => Date.parse(at) >= since;
const newest = (lines: ActivityEntry[]) => lines.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));

function blockedItem(s: AttentionStory, since: number): { reason: string; at: string } | null {
  if (s.status === "blocked") {
    const cause = s.blockCause ? PLAIN_CAUSE[s.blockCause] : "no cause was recorded";
    const blockLines = s.activity.filter((e) => e.kind === "block");
    return { reason: `blocked: ${cause}`, at: s.blockedAt ?? (blockLines.length ? newest(blockLines).at : "") };
  }
  const lines = s.activity.filter((e) => e.kind === "block" && atOrAfter(e.at, since));
  if (!lines.length) return null;
  const line = newest(lines);
  const code = (line.why ?? "").split(":")[0].trim();
  const plain = code in PLAIN_CAUSE ? PLAIN_CAUSE[code as BlockCause] : code;
  return { reason: `blocked: ${plain || "no cause was recorded"}`, at: line.at };
}

export function attentionFor(stories: AttentionStory[], since: number): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of stories) {
    const base = { story: { repo: s.repo, initiative: s.initiative, id: s.id, title: s.title }, link: storyLink(s) };
    const blocked = blockedItem(s, since);
    if (blocked) items.push({ ...base, kind: "blocked", ...blocked });
    const alerts = s.activity.filter((e) => e.kind === "alert" && atOrAfter(e.at, since));
    if (alerts.length) {
      const line = newest(alerts);
      items.push({ ...base, kind: "alert", reason: `alert: ${line.why || line.text}`, at: line.at });
    }
    const costs = s.activity.filter((e) => e.kind === "cost");
    if (s.mergedAt && atOrAfter(s.mergedAt, since) && costs.length) {
      items.push({ ...base, kind: "over-cap", reason: "merged past its cost cap", at: s.mergedAt });
    }
    if (s.verify && atOrAfter(s.verify.at, since) && s.verify.outOfScope.length) {
      items.push({ ...base, kind: "scope", reason: `changed files outside its scope: ${s.verify.outOfScope.join(", ")}`, at: s.verify.at });
    }
    if (s.coverage && atOrAfter(s.coverage.at, since) && s.coverage.untestedChanged > 0) {
      const n = s.coverage.untestedChanged;
      const link = `/coverage?repo=${encodeURIComponent(s.repo)}&initiative=${encodeURIComponent(s.initiative)}&story=${encodeURIComponent(s.id)}`;
      items.push({ ...base, kind: "untested", reason: `${n} changed ${n === 1 ? "line has" : "lines have"} no test`, link, at: s.coverage.at });
    }
    const advisors = s.activity.filter((e) => e.kind === "advisor" && atOrAfter(e.at, since));
    if (advisors.length) items.push({ ...base, kind: "advisor", reason: "used the advisor", at: newest(advisors).at });
  }
  // Stable sort on a fresh array; input is untouched.
  return items.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || Date.parse(b.at) - Date.parse(a.at));
}
