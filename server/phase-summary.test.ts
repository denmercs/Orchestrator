import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttentionItem } from "../shared/attention";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { appendActivity } from "./activity-log";
import { storyRecordDir } from "./story-record";
import { readFileSync, readdirSync } from "node:fs";
import { gapRowsChanged, gatherPhaseSummary, renderInitiativeSummary, renderPhaseSummary, summarizeAfterPass, summaryNetLines, summaryShipped, writePhaseSummary, type PhaseSummaryInput } from "./phase-summary";
import { readActivity, activityFile } from "./activity-log";

const item = (id: string, reason: string): AttentionItem => ({
  story: { repo: "r", initiative: "i", id, title: "t" },
  kind: "blocked",
  reason,
  link: "x",
  at: "2026-12-14T00:00:00Z",
});

const base: PhaseSummaryInput = {
  written: "2026-12-14",
  stories: [
    { id: "A1", title: "Read the acceptance verdict reliably", pr: { number: 440, url: "https://example.test/pull/440" } },
    { id: "A2", title: "Keep a record", pr: { number: 441 } },
    { id: "A3", title: "Old story" },
  ],
  gapRows: [{ story: "A6", pr: 447, rows: [{ id: "AGG-3", name: "Composed result", status: "✅" }] }],
  spend: { spent: 62.4, cap: 90, stories: 6, noCost: ["A2"], noCap: ["A5"] },
  attention: [item("A3", "blocked: the same tests keep failing")],
  // A1 added 120, A2 removed 40, A3 has no record; earlier phases netted +920 more
  net: { stories: [{ id: "A1", net: 120 }, { id: "A2", net: -40 }, { id: "A3", net: null }], running: 1000 },
  overhead: { spend: 0.0625, wall: 0.1 },
};

test("renders the four parts in order, with PR links, gap rows, spend and attention", () => {
  // Arrange + Act
  const md = renderPhaseSummary(base);

  // Assert: each part, in order, with the content the reader needs
  const heads = [...md.matchAll(/^#{2,3} .*$/gm)].map((m) => m[0]);
  assert.deepEqual(heads, ["## Summary", "### Shipped", "### Gap register", "### Spend", "### Net lines", "### Loop overhead", "### Attention"]);
  assert.match(md, /Written 2026-12-14 from the story records and telemetry\./);
  assert.match(md, /- A1 — Read the acceptance verdict reliably: \[PR #440\]\(https:\/\/example\.test\/pull\/440\)/);
  assert.match(md, /- A2 — Keep a record: PR #441\n/);
  assert.match(md, /- A3 — Old story: no PR recorded/);
  assert.match(md, /- AGG-3 Composed result: ✅ \(A6, PR #447\)/);
  assert.match(md, /\$62\.40 of \$90\.00 across 5 stories' caps\. No cost recorded for A2\. No cap set for A5\./);
  assert.match(md, /- A3 — blocked: the same tests keep failing/);
});

test("shows net lines per story, the phase total and the running total against the 66,000 baseline", () => {
  // Arrange + Act
  const md = renderPhaseSummary(base);

  // Assert: signed per-story values, "not recorded" for a story with none, +120 - 40 = +80, and 66,000 + 1,000
  assert.match(md, /### Net lines\n- A1: \+120\n- A2: -40\n- A3: not recorded\nPhase total: \+80\.\nRunning total: 67,000 lines \(66,000 baseline \+ 1,000 from this initiative's stories\)\.\n/);
});

test("the initiative summary repeats the net lines part for each phase", () => {
  // Arrange + Act
  const md = renderInitiativeSummary([{ label: "Phase 1", title: "First", input: base }, { label: "Phase 2", title: "Second", input: { ...base, net: { stories: [{ id: "B1", net: 5 }], running: 1005 } } }], "2026-12-14");

  // Assert: one part per phase, each with its own total and running total
  assert.equal(md.match(/\*\*Net lines\*\*/g)?.length, 2);
  assert.match(md, /Phase total: \+80\./);
  assert.match(md, /- B1: \+5\nPhase total: \+5\.\nRunning total: 67,005 lines/);
});

test("shows the loop overhead shares against the 15% line, and 'not recorded' for a share with no data", () => {
  // Arrange + Act
  const md = renderPhaseSummary(base);
  const none = renderPhaseSummary({ ...base, overhead: { spend: null, wall: null } });

  // Assert: 6.25% rounds to 6%; null is never shown as 0%
  assert.match(md, /### Loop overhead\nSpend 6%, wall time 10% \(SC-6 line 15%\)\.\n/);
  assert.match(none, /### Loop overhead\nSpend not recorded, wall time not recorded \(SC-6 line 15%\)\.\n/);
});

test("an over-line loop overhead adds the SC-6 line to Attention; an under-line one does not", () => {
  // Arrange + Act: wall time 20% is over the line even though spend is under it
  const over = renderPhaseSummary({ ...base, attention: [], overhead: { spend: 0.05, wall: 0.2 } });
  const under = renderPhaseSummary({ ...base, attention: [], overhead: { spend: 0.15, wall: 0.1 } });

  // Assert: exactly 15% is not over; an under-line phase with nothing else still says nothing needs a look
  assert.match(over, /### Attention\n- Loop overhead 20% is over the SC-6 line \(15%\)\n/);
  assert.doesNotMatch(over, /Nothing needs a look/);
  assert.doesNotMatch(under, /over the SC-6 line/);
  assert.match(under, /Nothing needs a look\./);
});

test("the initiative summary carries the loop overhead for each phase", () => {
  // Arrange + Act
  const md = renderInitiativeSummary([{ label: "Phase 1", title: "First", input: base }, { label: "Phase 2", title: "Second", input: { ...base, overhead: { spend: 0.3, wall: null } } }], "2026-12-14");

  // Assert
  assert.equal(md.match(/\*\*Loop overhead\*\*/g)?.length, 2);
  assert.match(md, /\*\*Loop overhead\*\*\nSpend 30%, wall time not recorded \(SC-6 line 15%\)\.\n/);
  assert.match(md, /- Loop overhead 30% is over the SC-6 line \(15%\)/);
});

test("uses the empty forms when no gap rows changed and nothing needs a look", () => {
  const md = renderPhaseSummary({ ...base, gapRows: [], attention: [], spend: { spent: 0, cap: 15, stories: 1, noCost: [], noCap: [] } });
  assert.match(md, /No gap register rows changed\./);
  assert.match(md, /Nothing needs a look\./);
  assert.match(md, /\$0\.00 of \$15\.00 across 1 story's cap\.\n/);
});

test("says the gap register is unavailable when gh could not be read", () => {
  const md = renderPhaseSummary({ ...base, gapRows: [], gapsUnavailable: true });
  assert.match(md, /Gap register changes unavailable/);
  assert.doesNotMatch(md, /No gap register rows changed/);
});

test("gapRowsChanged keeps only added register rows of the gap file, with id, name and status", () => {
  // Arrange: a diff touching the register (added, removed, header, separator rows) and another file with a table row
  const diff = [
    "diff --git a/docs/agent-loop-gaps.md b/docs/agent-loop-gaps.md",
    "--- a/docs/agent-loop-gaps.md",
    "+++ b/docs/agent-loop-gaps.md",
    "@@ -76,2 +76,2 @@",
    "+| ID | Area | Capability | Status |",
    "+|---|---|---|---|",
    "-| AGG-3 | Hierarchical agents | Composed result | 🟡 | old |",
    "+| AGG-3 | Hierarchical agents | Composed result | ✅ | new |",
    " | AGG-2 | Hierarchical agents | Cross-story conflict resolution | ✅ | unchanged |",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "+| X-1 | Area | Other file row | ✅ | x |",
  ].join("\n");

  // Act + Assert
  assert.deepEqual(gapRowsChanged(diff), [{ id: "AGG-3", name: "Composed result", status: "✅" }]);
  assert.deepEqual(gapRowsChanged(""), []);
});

const roots: string[] = [];
after(() => roots.forEach((root) => { rmSync(root, { recursive: true, force: true }); }));

const story = (id: string, fields: Record<string, string>) =>
  `---\nid: ${id}\ntitle: Story ${id}\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\nBody\n`;

// A repo with one initiative and one phase of stories, plus a home holding A1's record and a telemetry file.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "phase-summary-"));
  roots.push(root);
  const repo = join(root, "repo");
  const dir = join(repo, ".harness", "initiatives", "demo");
  const phaseDir = join(dir, "phases", "1-first");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(phaseDir, "phase.md"), "---\ntitle: First\n---\n");
  const files: Record<string, string> = {
    "01-a.md": story("A1", { status: "merged", pr: "11", cost_cap_usd: "15" }),
    "02-b.md": story("A2", { status: "merged", pr: "12", shape: "bugfix" }),
    "03-c.md": story("A3", { status: "blocked", block_cause: "stuck" }),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(phaseDir, "stories", name), text);
  // A story of another phase that is blocked: it must not reach this phase's Attention list.
  const otherDir = join(dir, "phases", "2-second");
  mkdirSync(join(otherDir, "stories"), { recursive: true });
  writeFileSync(join(otherDir, "stories", "01-z.md"), story("Z1", { status: "blocked", block_cause: "stuck" }));

  const home = join(root, "home");
  const init = { root: repo, slug: "demo", dir };
  mkdirSync(storyRecordDir(repo, "demo", "A1", home), { recursive: true });
  writeFileSync(join(storyRecordDir(repo, "demo", "A1", home), "record.json"), JSON.stringify({ ci: { pr: 111, url: "https://example.test/pull/111", checks: [] } }));
  const telemetryFile = join(root, "telemetry.jsonl");
  const row = (story: string, costUsd: number) => JSON.stringify({ at: "2026-12-14T00:00:00Z", agentId: `ag-${story}`, provider: "claude", step: "implement", used: 1, max: 2, event: "turn", initiative: "demo", story, costUsd });
  writeFileSync(telemetryFile, `${row("A1", 1)}\n${row("A1", 2.5)}\n`);
  return { init, phaseDir, home, telemetryFile };
}

test("gatherPhaseSummary reads PRs, gap rows, spend and this phase's attention from disk", async () => {
  // Arrange: A1 has a record (PR 111) and cost; A2 has only a frontmatter PR; A3 is blocked
  const { init, phaseDir, home, telemetryFile } = fixture();
  appendActivity(init.dir, { at: "2026-12-14T00:00:00Z", who: "loop", kind: "block", story: "Z1", text: "blocked Z1", why: "stuck" } as never);
  const diffs: Record<string, string> = {
    "111": "diff --git a/docs/agent-loop-gaps.md b/docs/agent-loop-gaps.md\n+++ b/docs/agent-loop-gaps.md\n+| AGG-3 | Hierarchical agents | Composed result | ✅ | x |\n",
    "12": "",
  };
  const asked: string[] = [];
  const gh = async (args: string[]) => {
    asked.push(args[2]);
    return diffs[args[2]];
  };

  // Act
  const input = await gatherPhaseSummary(init, phaseDir, { home, telemetryFile, now: new Date("2026-12-14T10:00:00Z"), gh });

  // Assert
  assert.equal(input.written, "2026-12-14");
  assert.deepEqual(input.stories, [
    { id: "A1", title: "Story A1", shape: "feature", pr: { number: 111, url: "https://example.test/pull/111" } },
    { id: "A2", title: "Story A2", shape: "bugfix", pr: { number: 12 } },
  ]);
  assert.deepEqual(asked, ["111", "12"]);
  assert.deepEqual(input.gapRows, [{ story: "A1", pr: 111, rows: [{ id: "AGG-3", name: "Composed result", status: "✅" }] }]);
  assert.equal(input.gapsUnavailable, false);
  assert.deepEqual(input.spend, { spent: 2.5, cap: 15, stories: 2, noCost: ["A2"], noCap: ["A2"] });
  assert.deepEqual(input.attention.map((i) => i.story.id), ["A3"]);
});

test("gatherPhaseSummary fills loop overhead from this phase's stories in telemetry, all time", async () => {
  // Arrange: A1 has a loop-caused failed attempt ($3, 200ms) and a done one ($7, 800ms); A3 (blocked, same phase) has a
  // story-caused block; Z1 (another phase) has a wasted attempt that must not count
  const { init, phaseDir, home, telemetryFile } = fixture();
  const at = (s: number) => `2026-12-01T00:00:${String(s).padStart(2, "0")}Z`;
  const turn = (story: string, s: number, turnCostUsd: number) => ({ at: at(s), event: "turn", story, turnCostUsd });
  const end = (story: string, from: number, to: number, outcome: string, cause?: string) => ({ at: at(to), event: "step.end", story, startedAt: at(from), durationMs: (to - from) * 100, outcome, cause });
  const rows = [turn("A1", 1, 3), end("A1", 0, 2, "failed", "session-died"), turn("A1", 4, 7), end("A1", 3, 11, "done"), turn("A3", 13, 5), end("A3", 12, 14, "blocked", "verify"), turn("Z1", 21, 9), end("Z1", 20, 22, "failed", "session-died")];
  writeFileSync(telemetryFile, `${rows.map((r) => JSON.stringify({ agentId: "ag", provider: "claude", step: "implement", used: 1, max: 2, initiative: "demo", ...r })).join("\n")}\n`);

  // Act
  const input = await gatherPhaseSummary(init, phaseDir, { home, telemetryFile, now: new Date("2026-12-14T10:00:00Z"), gh: async () => "" });

  // Assert: spend 3 of 15, wall 200ms of 1200ms
  assert.equal(input.overhead.spend, 3 / 15);
  assert.equal(input.overhead.wall, 200 / 1200);
});

test("gatherPhaseSummary has no loop overhead shares when there is no telemetry", async () => {
  const { init, phaseDir, home } = fixture();
  const input = await gatherPhaseSummary(init, phaseDir, { home, telemetryFile: join(home, "none.jsonl"), gh: async () => "" });
  assert.deepEqual(input.overhead, { spend: null, wall: null });
});

test("gatherPhaseSummary reads net_lines per merged story and sums the running total across this and earlier phases only", async () => {
  // Arrange: phase 1 merged A1 (+120) and A2 (no record); phase 2 merged Z1 (-40); a later phase 3 merged Y1 (+9000)
  const { init, phaseDir, home, telemetryFile } = fixture();
  writeFileSync(join(phaseDir, "stories", "01-a.md"), story("A1", { status: "merged", pr: "11", net_lines: "120" }));
  const second = join(init.dir, "phases", "2-second");
  writeFileSync(join(second, "stories", "01-z.md"), story("Z1", { status: "merged", pr: "21", net_lines: "-40" }));
  const third = join(init.dir, "phases", "3-third");
  mkdirSync(join(third, "stories"), { recursive: true });
  writeFileSync(join(third, "stories", "01-y.md"), story("Y1", { status: "merged", pr: "31", net_lines: "9000" }));
  const deps = { home, telemetryFile, now: new Date("2026-12-14T10:00:00Z"), gh: async () => "" };

  // Act
  const first = await gatherPhaseSummary(init, phaseDir, deps);
  const next = await gatherPhaseSummary(init, second, deps);

  // Assert: the blocked A3 is left out; "not recorded" is null; the running total stops at the phase asked for
  assert.deepEqual(first.net, { stories: [{ id: "A1", net: 120 }, { id: "A2", net: null }], running: 120 });
  assert.deepEqual(next.net, { stories: [{ id: "Z1", net: -40 }], running: 80 });
});

test("a story whose net lines the factory recorded is marked (factory) in the Net lines section", async () => {
  // Arrange: A1 was recorded by the loop, F1 by the factory merge (`net_from: factory`)
  const { init, phaseDir, home, telemetryFile } = fixture();
  writeFileSync(join(phaseDir, "stories", "01-a.md"), story("A1", { status: "merged", pr: "11", net_lines: "5" }));
  writeFileSync(join(phaseDir, "stories", "02-f.md"), story("F1", { status: "merged", pr: "12", net_lines: "120", net_from: "factory" }));
  const deps = { home, telemetryFile, now: new Date("2026-12-14T10:00:00Z"), gh: async () => "" };

  // Act
  const { net } = await gatherPhaseSummary(init, phaseDir, deps);

  // Assert
  assert.deepEqual(net.stories.find((item) => item.id === "F1"), { id: "F1", net: 120, factory: true });
  assert.equal(net.stories.find((item) => item.id === "A1")?.factory, undefined);
  assert.ok(summaryNetLines(net).includes("- F1: +120 (factory)"));
  assert.ok(summaryNetLines(net).includes("- A1: +5"));
});

test("gatherPhaseSummary treats a blank net_lines as not recorded, not as zero", async () => {
  // Arrange: A1 has an empty `net_lines:` field
  const { init, phaseDir, home, telemetryFile } = fixture();
  writeFileSync(join(phaseDir, "stories", "01-a.md"), story("A1", { status: "merged", pr: "11", net_lines: "" }));

  // Act
  const input = await gatherPhaseSummary(init, phaseDir, { home, telemetryFile, now: new Date("2026-12-14T10:00:00Z"), gh: async () => "" });

  // Assert
  assert.deepEqual(input.net.stories.find((s) => s.id === "A1"), { id: "A1", net: null });
});

test("gatherPhaseSummary marks the gap register unavailable when gh fails, and copes with no telemetry file", async () => {
  const { init, phaseDir, home } = fixture();
  const gh = async () => {
    throw new Error("gh is not logged in");
  };
  const input = await gatherPhaseSummary(init, phaseDir, { home, telemetryFile: join(home, "none.jsonl"), gh });
  assert.equal(input.gapsUnavailable, true);
  assert.deepEqual(input.gapRows, []);
  assert.deepEqual(input.spend.noCost, ["A1", "A2"]);
});

test("writePhaseSummary adds one Summary to phase.md, replaces it on a second run, and leaves the rest alone", async () => {
  // Arrange: a phase.md with frontmatter, an Acceptance section before and a Notes section after
  const { init, phaseDir, home, telemetryFile } = fixture();
  const file = join(phaseDir, "phase.md");
  writeFileSync(file, "---\ntitle: First\nacceptance: pass\n---\n\n## Acceptance\n\nAll good.\n");
  const gh = async () => "";
  let written = "2026-12-14";
  const run = () => writePhaseSummary(init, phaseDir, { home, telemetryFile, gh, now: new Date(`${written}T10:00:00Z`) });

  // Act
  assert.equal(await run(), true);
  written = "2026-12-15";
  assert.equal(await run(), true);

  // Assert: exactly one Summary, the newer one; frontmatter and Acceptance untouched
  const text = readFileSync(file, "utf8");
  assert.equal(text.match(/^## Summary$/gm)?.length, 1);
  assert.match(text, /Written 2026-12-15 from the story records/);
  assert.doesNotMatch(text, /2026-12-14/);
  assert.match(text, /^---\ntitle: First\nacceptance: pass\n---\n\n## Acceptance\n\nAll good\.\n\n## Summary\n/);
  assert.match(text, /- A1 — Story A1 \(feature\): \[PR #111\]/);
});

test("writePhaseSummary logs one acceptance line and does not throw when gathering fails", async () => {
  const { init, phaseDir } = fixture();
  const before = readFileSync(join(phaseDir, "phase.md"), "utf8");

  const ok = await writePhaseSummary(init, phaseDir, {
    gather: async () => {
      throw new Error("telemetry exploded");
    },
  });

  assert.equal(ok, false);
  assert.equal(readFileSync(join(phaseDir, "phase.md"), "utf8"), before);
  const lines = readActivity([activityFile(init.dir)]).filter((e) => e.kind === "acceptance");
  assert.equal(lines.length, 1);
  assert.match(lines[0].why ?? "", /telemetry exploded/);
});

test("summarizeAfterPass writes the initiative Summary only when every phase is accepted, keeps the index, and replaces on a second run", async () => {
  // Arrange: phase 1 is merged and passed; phase 2 still has a blocked story; initiative.md has an index between markers
  const { init, phaseDir, home, telemetryFile } = fixture();
  writeFileSync(join(phaseDir, "phase.md"), "---\ntitle: First\nacceptance: pass\n---\n");
  writeFileSync(join(phaseDir, "stories", "03-c.md"), story("A3", { status: "merged", pr: "13" }));
  const index = "<!-- harness:phases:start -->\n| Phase |\n<!-- harness:phases:end -->";
  const file = join(init.dir, "initiative.md");
  writeFileSync(file, `# Demo\n\n## Phases\n\n${index}\n`);
  const deps = { home, telemetryFile, gh: async () => "", now: new Date("2026-12-14T10:00:00Z") };

  // Act + Assert: phase 2 not accepted yet → no initiative Summary, phase Summary still written
  await summarizeAfterPass(init, phaseDir, deps);
  assert.doesNotMatch(readFileSync(file, "utf8"), /## Summary/);
  assert.match(readFileSync(join(phaseDir, "phase.md"), "utf8"), /^## Summary$/m);

  // Phase 2 merges and passes → the last phase passing writes it
  const second = join(init.dir, "phases", "2-second");
  writeFileSync(join(second, "stories", "01-z.md"), story("Z1", { status: "merged", pr: "21" }));
  writeFileSync(join(second, "phase.md"), "---\ntitle: Second\nacceptance: pass\n---\n");
  await summarizeAfterPass(init, second, deps);
  await summarizeAfterPass(init, second, { ...deps, now: new Date("2026-12-15T10:00:00Z") });

  const text = readFileSync(file, "utf8");
  assert.equal(text.match(/^## Summary$/gm)?.length, 1);
  assert.match(text, /Written 2026-12-15/);
  assert.match(text, /### Phase 1 — First/);
  assert.match(text, /### Phase 2 — Second/);
  assert.match(text, /\*\*Shipped\*\*/);
  assert.ok(text.includes(index));
});

test("gatherPhaseSummary asks for every merged story's PR diff at once, not one after another", async () => {
  // Arrange: two merged stories with PRs; gh never answers until both calls have started
  const { init, phaseDir, home, telemetryFile } = fixture();
  writeFileSync(join(phaseDir, "stories", "03-c.md"), story("A3", { status: "merged", pr: "13" }));
  let started = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  const gh = async () => {
    if (++started >= 2) release();
    await both;
    return "";
  };

  // Act
  const done = gatherPhaseSummary(init, phaseDir, { home, telemetryFile, gh });
  const result = await Promise.race([done.then(() => "done"), new Promise((r) => setTimeout(() => r("serial"), 500))]);

  // Assert
  assert.equal(result, "done");
});

test("summarizeAfterPass gathers the phase it just wrote only once when it writes the initiative Summary", async () => {
  // Arrange: a single accepted phase
  const { init, phaseDir, home, telemetryFile } = fixture();
  for (const f of readdirSync(join(init.dir, "phases"))) if (f !== "1-first") rmSync(join(init.dir, "phases", f), { recursive: true, force: true });
  writeFileSync(join(phaseDir, "phase.md"), "---\ntitle: First\nacceptance: pass\n---\n");
  for (const f of readdirSync(join(phaseDir, "stories"))) writeFileSync(join(phaseDir, "stories", f), readFileSync(join(phaseDir, "stories", f), "utf8").replace(/status: \w+/, "status: merged"));
  writeFileSync(join(init.dir, "initiative.md"), "# Demo\n");
  let gathers = 0;
  const gather: typeof gatherPhaseSummary = (i, d, deps) => {
    gathers++;
    return gatherPhaseSummary(i, d, deps);
  };

  // Act
  await summarizeAfterPass(init, phaseDir, { home, telemetryFile, gh: async () => "", gather });

  // Assert
  assert.match(readFileSync(join(init.dir, "initiative.md"), "utf8"), /^## Summary$/m);
  assert.equal(gathers, 1);
});

test("summaryShipped names a story's shape", () => {
  assert.deepEqual(summaryShipped([{ id: "S1", title: "Fix it", shape: "bugfix", pr: { number: 7 } }]), ["- S1 — Fix it (bugfix): PR #7"]);
});
