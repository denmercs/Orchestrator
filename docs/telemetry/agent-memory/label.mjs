// Offline labeler for replay new-findings.md and dedupe-sample.md. Never imported by server/, client/ or shared/.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LABEL_COST_CAP_USD = 3;
const DIFF_CAP = 30_000;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const FRONTMATTER = "---\nlabeled_by: model\n---\n";
const UNLABELLED = /^- \[ \] yes \/ no — (.*)$/;
const FINDING_LINE = /^- \[ \] yes \/ no — (?:(\S*)\/)?(\S+) r(\d+) (none|facts\+corrections|facts): (.*)$/;
// Conservative reserve so the cap stops before an ask that would push spend over.
const CALL_RESERVE_USD = 0.001;

// The model often adds prose after the JSON, so read the first {...} object in the reply.
const unfence = (text) => (String(text).match(/\{[^{}]*\}/) ?? [String(text).trim()])[0];

const FINDING_SYSTEM = [
  "You judge whether a replayed code-review finding is valid: it points at a real problem in the change, not a nit or hallucination.",
  'Answer with JSON only, no prose and no code fence: {"valid":true} or {"valid":false}.',
].join("\n");

const DEDUPE_SYSTEM = [
  "You judge whether two correction observations describe the same underlying mistake (a true duplicate) or not.",
  'Answer with JSON only, no prose and no code fence: {"duplicate":true} or {"duplicate":false}.',
].join("\n");

function stripFrontmatter(text) {
  const m = text.match(/^---\n[\s\S]*?\n---\n?/);
  return m ? text.slice(m[0].length) : text;
}

function parseValid(text) {
  try {
    const parsed = JSON.parse(unfence(text));
    if (parsed.valid === true) return "yes";
    if (parsed.valid === false) return "no";
  } catch { /* unreadable */ }
  return null;
}

function parseDuplicate(text) {
  try {
    const parsed = JSON.parse(unfence(text));
    if (parsed.duplicate === true) return "yes";
    if (parsed.duplicate === false) return "no";
  } catch { /* unreadable */ }
  return null;
}

function formatContext(context, hint) {
  const value = typeof context === "function" ? context(hint) : context;
  if (!value || typeof value !== "object") return "";
  const parts = [];
  if (value.title) parts.push(`Title: ${value.title}`);
  if (value.body) parts.push(`Body:\n${value.body}`);
  if (value.findings?.length) parts.push(`Recorded findings:\n${value.findings.map((f) => `- ${f}`).join("\n")}`);
  if (value.diff) parts.push(`Diff:\n${value.diff}`);
  return parts.join("\n\n");
}

function tickLine(line, label) {
  return line.replace(/^- \[ \] yes \/ no — /, `- [x] ${label} — `);
}

async function labelChecklist(text, { ask, system, parse, context = {}, costCap = LABEL_COST_CAP_USD, promptFor } = {}) {
  const cap = Number.isFinite(costCap) && costCap >= 0 ? costCap : 0;
  const body = stripFrontmatter(text ?? "");
  let spentUsd = 0;
  let lastCost = 0;
  let stopped = null;
  const staticCtx = typeof context === "function" ? null : formatContext(context);
  const out = [];
  for (const line of body.split("\n")) {
    const m = line.match(UNLABELLED);
    if (!m) {
      out.push(line);
      continue;
    }
    const reserve = lastCost || CALL_RESERVE_USD;
    if (spentUsd + reserve > cap) {
      stopped = "cap";
      out.push(line);
      continue;
    }
    const hint = { line, tail: m[1] };
    const fm = line.match(FINDING_LINE);
    if (fm) {
      hint.kind = "finding";
      hint.initiative = fm[1] ?? "";
      hint.story = fm[2];
      hint.round = Number(fm[3]);
      hint.arm = fm[4];
      hint.finding = fm[5];
    }
    const ctx = staticCtx ?? formatContext(context, hint);
    const prompt = [ctx, promptFor(hint, m[1]), ""].filter(Boolean).join("\n\n");
    const { text: reply, costUsd } = await ask(system, prompt);
    if (typeof costUsd === "number" && Number.isFinite(costUsd)) {
      spentUsd += costUsd;
      lastCost = costUsd;
    }
    if (spentUsd > cap) stopped = "cap";
    const label = parse(reply);
    out.push(label ? tickLine(line, label) : line);
  }
  return { text: `${FRONTMATTER}${out.join("\n")}`, spentUsd, stopped };
}

// Turns `- [ ] yes / no — …` lines into ticked yes/no; unreadable replies and cap stops leave them unticked.
export async function labelFindings(text, { ask, context = {}, costCap = LABEL_COST_CAP_USD } = {}) {
  return labelChecklist(text, {
    ask,
    system: FINDING_SYSTEM,
    parse: parseValid,
    context,
    costCap,
    promptFor: (_hint, tail) => `Finding: ${tail}`,
  });
}

// Ticks dedupe-sample checklist lines; `parseDedupeLabels` reads the result.
export async function labelDedupe(text, { ask, costCap = LABEL_COST_CAP_USD } = {}) {
  return labelChecklist(text, {
    ask,
    system: DEDUPE_SYSTEM,
    parse: parseDuplicate,
    costCap,
    promptFor: (_hint, tail) => `Pair: ${tail}`,
  });
}

const readCorpus = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l)];
          } catch {
            return [];
          }
        })
    : [];

function corpusRowFor(corpus, { initiative, story, round }) {
  return corpus.find((r) => r.initiative === initiative && r.story === story && r.round === round);
}

function defaultGitDiff(repo, base, commit) {
  if (!base || !commit) return "";
  try {
    return execFileSync("git", ["-C", repo, "diff", `${base}...${commit}`], { encoding: "utf8", maxBuffer: 1 << 28 });
  } catch {
    return "";
  }
}

function findingContext(corpus, gitDiff, hint) {
  if (hint?.kind !== "finding") return {};
  const row = corpusRowFor(corpus, hint);
  if (!row) return {};
  const diff = gitDiff(row.base, row.commit);
  return {
    title: row.title,
    body: row.body,
    findings: row.findings ?? [],
    diff: diff.slice(0, DIFF_CAP),
  };
}

// argv: `--root <dir>`. Labels `new-findings.md` and `dedupe-sample.md` under `.harness/replay/run/`; logs total model cost.
export async function main(argv = [], { repoRoot = REPO_ROOT, ask, log = console.log, gitDiff } = {}) {
  const runAsk = ask ?? (await import("../../../server/ask.ts")).defaultAsk();
  let root = resolve(repoRoot);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) root = resolve(argv[++i]);
  }
  const runDir = join(root, ".harness", "replay", "run");
  const corpus = readCorpus(join(root, ".harness", "replay", "corpus.jsonl"));
  const diffFn = gitDiff ?? ((base, commit) => defaultGitDiff(root, base, commit));
  let spentUsd = 0;
  let capLeft = LABEL_COST_CAP_USD;

  const findingsFile = join(runDir, "new-findings.md");
  if (existsSync(findingsFile)) {
    const raw = readFileSync(findingsFile, "utf8");
    const { text, spentUsd: s } = await labelFindings(raw, {
      ask: runAsk,
      costCap: capLeft,
      context: (hint) => findingContext(corpus, diffFn, hint),
    });
    writeFileSync(findingsFile, text);
    spentUsd += s;
    capLeft = Math.max(0, capLeft - s);
  }

  const dedupeFile = join(runDir, "dedupe-sample.md");
  if (existsSync(dedupeFile)) {
    const raw = readFileSync(dedupeFile, "utf8");
    const { text, spentUsd: s } = await labelDedupe(raw, { ask: runAsk, costCap: capLeft });
    writeFileSync(dedupeFile, text);
    spentUsd += s;
  }

  log(`label cost $${spentUsd.toFixed(4)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}