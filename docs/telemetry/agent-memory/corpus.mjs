// Offline corpus for the memory replay (S7): one row per Review round to replay. Never imported by server/, client/ or shared/.
// Writes .harness/replay/corpus.jsonl in the repo. Reads Claude transcripts and `gh`; run by hand.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loopAgents } from "../s11/load.mjs";
import { reviewFindings, written } from "./backfill.mjs";
import { readOutcome } from "../../../shared/story-outcome.ts";
import { readSection } from "../../../shared/story-method.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (initiative, story) => `${initiative}/${story}`;

// stories: [{ initiative, id, title?, body? }]; `body` is the story file without frontmatter and `## Outcome`. agents: loopAgents() records.
// prCommits: { "initiative/story": [{ oid, committedDate, parent?, parentDate? }] }, oldest first, `parent` and `parentDate` set on the first commit. findingsByRound: { "initiative/story": { [round]: string[] } }.
// plans: { "initiative/story": { plan, cycles } }. outcomes: { "initiative/story": { rounds, fixAttempts } } from each story's frontmatter.
// Failed rows: every Review round before the story's last (it merged, so each earlier round failed).
// Controls (a round with recorded findings is never one): round-1 Reviews of stories that never failed ("first-pass") and the last Review of stories that did ("final-pass"), and the last round of stories with no agent record ("story-record"), most recent first; `controls` defaults to the number of failed rows.
export function corpusRows({ stories = [], agents = [], prCommits = {}, findingsByRound = {}, plans = {}, outcomes = {}, controls } = {}) {
  const reviews = agents.filter((a) => a.step === "review" && Number.isFinite(a.round));
  const build = (story, agent, kind, source) => {
    const key = keyOf(story.initiative, story.id);
    const commits = prCommits[key] ?? [];
    const head = commits.filter((c) => Date.parse(c.committedDate) <= Date.parse(agent.createdAt)).pop();
    if (!head) return null;
    return {
      initiative: story.initiative,
      story: story.id,
      title: story.title || story.id,
      body: story.body ?? "",
      round: agent.round,
      kind,
      ...(source ? { source } : {}),
      commit: head.oid,
      base: commits[0].parent ?? null,
      asOf: commits[0].parentDate ?? commits[0].committedDate, // d5: the story's base, not its first commit
      findings: kind === "failed" ? (findingsByRound[key]?.[agent.round] ?? []) : [],
      plan: plans[key]?.plan ?? "",
      cycles: plans[key]?.cycles ?? "",
    };
  };
  const failed = [];
  const candidates = [];
  for (const story of stories) {
    const mine = reviews.filter((a) => a.initiative === story.initiative && a.story === story.id).sort((a, b) => a.round - b.round);
    const last = mine.length ? mine[mine.length - 1].round : 0;
    // No local agent record: a merged story whose Review passed its last round with no CI fix after it was replayed on the PR's last commit.
    const record = outcomes[keyOf(story.initiative, story.id)];
    const commits = prCommits[keyOf(story.initiative, story.id)] ?? [];
    if (!mine.length && record?.rounds >= 1 && record.fixAttempts === 0 && commits.length) {
      candidates.push([story, { round: record.rounds, createdAt: commits[commits.length - 1].committedDate }, "story-record"]);
    }
    for (const agent of mine) {
      if (agent.round < last) failed.push([story, agent]);
      else candidates.push([story, agent, last === 1 ? "first-pass" : "final-pass"]);
    }
  }
  const rows = failed.map(([s, a]) => build(s, a, "failed")).filter(Boolean);
  const take = controls ?? rows.length;
  const picked = candidates
    .sort((a, b) => byText(b[1].createdAt ?? "", a[1].createdAt ?? ""))
    .filter(([s, a]) => !findingsByRound[keyOf(s.initiative, s.id)]?.[a.round]?.length)
    .map(([s, a, source]) => build(s, a, "control", source))
    .filter(Boolean)
    .slice(0, take);
  return [...rows, ...picked];
}

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"], ...opts });
const readEntries = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const frontmatter = (text) => {
  const block = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  return Object.fromEntries(block.split("\n").flatMap((l) => { const i = l.indexOf(":"); return i > 0 ? [[l.slice(0, i).trim(), l.slice(i + 1).trim()]] : []; }));
};

function storyFiles(repo) {
  const files = [];
  const base = join(repo, ".harness", "initiatives");
  for (const initiative of readdirSync(base).sort()) {
    const phases = join(base, initiative, "phases");
    let phaseDirs = [];
    try { phaseDirs = readdirSync(phases).sort(); } catch { continue; }
    for (const phase of phaseDirs) {
      const dir = join(phases, phase, "stories");
      let names = [];
      try { names = readdirSync(dir).filter((n) => n.endsWith(".md")).sort(); } catch { continue; }
      for (const n of names) {
        const text = readFileSync(join(dir, n), "utf8");
        const fm = frontmatter(text);
        if (fm.status === "merged") files.push({ initiative, id: fm.id, title: fm.title, body: storyBody(text), text, fm });
      }
    }
  }
  return files;
}

// What the loop hands a Review as the story body: the file without frontmatter, and without `## Outcome` so recorded findings don't leak.
export function storyBody(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
  return body.replace(/^##[ \t]+Outcome[ \t]*\n[\s\S]*?(?=^##[ \t]|(?![\s\S]))/m, "").trim();
}

// `## Outcome` round lines: { [round]: string[] }.
function outcomeFindings(text) {
  const out = {};
  for (const entry of readOutcome(text).entries) {
    const m = /^Review round (\d+)$/.exec(entry.title);
    if (m) out[m[1]] = entry.lines.map((l) => l.replace(/^[-*]\s+/, "")).filter((l) => l !== "(no findings written)");
  }
  return out;
}

// The Plan agent's last write of `## Plan` and of `## Cycles`.
function planSections(entries) {
  const texts = entries.flatMap((e) => (e?.type === "assistant" && Array.isArray(e.message?.content) ? e.message.content : []))
    .flatMap((b) => (b.type === "tool_use" ? [written(b)] : []))
    .filter((t) => typeof t === "string");
  const last = (heading) => {
    for (let i = texts.length - 1; i >= 0; i--) {
      const s = readSection(texts[i], heading).trim();
      if (s) return s;
    }
    return "";
  };
  return { plan: last("Plan"), cycles: last("Cycles") };
}

// deps (tests): loopAgents, run, exit, repo (default root when no --root).
export function main(argv = process.argv, deps = {}) {
  const { loopAgents: loadAgents = loopAgents, run: exec = run, exit = (code) => process.exit(code) } = deps;
  const argValue = (name) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : undefined; };
  const repo = argValue("--root")
    ? resolve(argValue("--root"))
    : deps.repo ?? resolve(exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: HERE }).trim(), "..");
  const controls = argValue("--controls") === undefined ? undefined : Number(argValue("--controls"));
  if (controls !== undefined && !(Number.isInteger(controls) && controls >= 0)) {
    console.error("--controls takes a whole number");
    return exit(1);
  }
  const capArg = argValue("--cap");
  const cap = capArg === undefined ? undefined : Number(capArg);
  if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) {
    console.error("--cap takes a positive number of US dollars");
    return exit(1);
  }
  const files = storyFiles(repo);
  // No S11 cutoff: the replay corpus wants every loop agent, however recent.
  const all = loadAgents({ repo, until: "9999" }).sort((a, b) => byText(a.createdAt ?? "", b.createdAt ?? "") || byText(a.id, b.id));
  const prCommits = {};
  try {
    const prs = JSON.parse(exec("gh", ["pr", "list", "--state", "merged", "--limit", "1000", "--json", "number,headRefName"], { cwd: repo }));
    for (const f of files) {
      const pr = prs.find((p) => String(p.number) === f.fm.pr) ?? prs.find((p) => p.headRefName === f.fm.branch);
      if (!pr) continue;
      const commits = (JSON.parse(exec("gh", ["pr", "view", String(pr.number), "--json", "commits"], { cwd: repo })).commits ?? [])
        .map((c) => ({ oid: c.oid, committedDate: c.committedDate }));
      if (!commits.length) continue;
      // gh's output has no parent; asOf (d5) is the parent's committer date.
      commits[0].parent = exec("git", ["rev-parse", `${commits[0].oid}^`], { cwd: repo }).trim();
      commits[0].parentDate = exec("git", ["show", "-s", "--format=%cI", commits[0].parent], { cwd: repo }).trim();
      prCommits[keyOf(f.initiative, f.id)] = commits;
    }
  } catch (err) {
    console.error(`gh or git failed, nothing written: ${err.stderr || err.message}`);
    return exit(1);
  }

  const findingsByRound = {};
  const plans = {};
  const entriesOf = (a) => (a.transcript ? readEntries(a.transcript) : null);
  for (const f of files) {
    const key = keyOf(f.initiative, f.id);
    const mine = all.filter((a) => a.initiative === f.initiative && a.story === f.id);
    const byRound = outcomeFindings(f.text);
    for (const a of mine.filter((x) => x.step === "review")) {
      if (byRound[a.round]?.length) continue;
      const entries = entriesOf(a);
      if (!entries) continue;
      const found = reviewFindings(entries);
      if (found.marker === "review-failed" || found.findings.length) byRound[a.round] = found.findings;
    }
    findingsByRound[key] = byRound;
    const planAgent = mine.filter((a) => a.step === "plan" && a.transcript).pop();
    if (planAgent) plans[key] = planSections(readEntries(planAgent.transcript));
  }

  const outcomes = {};
  for (const f of files) {
    const o = readOutcome(f.text);
    // review_rounds counts the failed rounds; the round that passed is the next one, and only a Merged entry says one did.
    if (o.entries.some((e) => e.title === "Merged")) outcomes[keyOf(f.initiative, f.id)] = { rounds: o.reviewRounds + 1, fixAttempts: o.fixAttempts };
  }
  const stories = files.map((f) => ({ initiative: f.initiative, id: f.id, title: f.title, body: f.body }));
  const rows = corpusRows({ stories, agents: all, prCommits, findingsByRound, plans, outcomes, controls });
  const out = join(repo, ".harness", "replay", "corpus.jsonl");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  const failed = rows.filter((r) => r.kind === "failed").length;
  if (cap !== undefined) writeFileSync(join(dirname(out), "cost-cap"), `${cap}\n`);
  console.log(`corpus.jsonl: ${failed} failed, ${rows.length - failed} control rows → ${out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
