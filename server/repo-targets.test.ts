import assert from "node:assert/strict";
import { test } from "node:test";
import type { TelemetryRow } from "./context-telemetry";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breachEvents, createRepoTargets, fileSource, MIN_TARGET_STORIES, storyMetrics, targetsFor, targetsLink, type StoryInput, type TargetSource } from "./repo-targets";

function row(at: string, agentId: string, event: TelemetryRow["event"], extra: Partial<TelemetryRow> = {}): TelemetryRow {
  return { at, agentId, provider: "claude", step: null, used: 1000, max: 200_000, event, initiative: "init", story: "s1", ...extra };
}

const story = (text: string): StoryInput => ({ initiative: "init", id: "s1", mergedAt: "2026-10-02T00:00:00.000Z", text });

const BLOCKED = "---\ntitle: One\n---\n\n## Outcome\n\n### Blocked\n- needs a decision\n\n### Merged\n- 1 review round\n";
const CLEAN = "---\ntitle: One\n---\n\n## Outcome\n\n### Merged\n- 1 review round\n";

const ROWS: TelemetryRow[] = [
  // implement: two turns 10 minutes apart; one agent, cost 0.5 then 1.0
  row("2026-10-01T10:00:00.000Z", "a1", "turn", { step: "implement", costUsd: 0.5 }),
  row("2026-10-01T10:10:00.000Z", "a1", "turn", { step: "implement", costUsd: 1.0 }),
  // review: a stopped turn then a turn 20 minutes later, a second agent, cost 0.25
  row("2026-10-01T11:00:00.000Z", "a2", "turn.stopped", { step: "review", costUsd: 0.1 }),
  row("2026-10-01T11:20:00.000Z", "a2", "turn", { step: "review", costUsd: 0.25 }),
  // another story's row is ignored
  row("2026-10-01T12:00:00.000Z", "a3", "turn.stopped", { step: "implement", costUsd: 9, story: "other" }),
  // a non-turn row is not a turn
  row("2026-10-01T11:15:00.000Z", "a2", "warning", { step: "review", level: "amber" }),
];

test("storyMetrics gives cost, cycle minutes, error rate, stuck rate and whether it needed the person", () => {
  // Arrange and act: a story that was blocked once, with 2 step runs and 4 turn-ish rows.
  const m = storyMetrics(story(BLOCKED), ROWS);

  // Assert each value.
  assert.equal(m.cost, 1.25);
  // implement 10 min, review 20 min, mean 15.
  assert.equal(m.cycleMinutes, 15);
  // 1 stopped of 4 turn and turn.stopped rows.
  assert.equal(m.errorRate, 0.25);
  // 1 Blocked entry over 2 step runs.
  assert.equal(m.stuckRate, 0.5);
  assert.equal(m.neededPerson, true);
});

test("a story with no Blocked entry did not need the person and is not stuck", () => {
  const m = storyMetrics(story(CLEAN), ROWS);
  assert.equal(m.neededPerson, false);
  assert.equal(m.stuckRate, 0);
});

test("a story with no telemetry rows gives null for the telemetry values but still knows if it needed the person", () => {
  const m = storyMetrics(story(BLOCKED), []);
  assert.deepEqual(m, { cost: null, cycleMinutes: null, errorRate: null, stuckRate: null, neededPerson: true });
});

// A source of n merged stories s1..sn (one day apart), each with one step run whose cost is costOf(i) and
// whose story file is blocked when blockedOf(i). Listed newest first to show targetsFor sorts by merged_at.
function sourceOf(n: number, costOf: (i: number) => number, blockedOf: (i: number) => boolean = () => false): TargetSource {
  const stories: StoryInput[] = [];
  const rows: TelemetryRow[] = [];
  for (let i = 1; i <= n; i++) {
    const id = `s${i}`;
    stories.push({ initiative: "init", id, mergedAt: new Date(Date.UTC(2026, 9, i)).toISOString(), text: blockedOf(i) ? BLOCKED : CLEAN });
    rows.push(row("2026-10-01T10:00:00.000Z", `a${i}`, "turn", { step: "implement", costUsd: costOf(i), story: id }));
  }
  return { stories: () => stories.reverse(), telemetry: async () => rows };
}

test("under 5 merged stories every target is null", async () => {
  const t = await targetsFor("/repo", sourceOf(MIN_TARGET_STORIES - 1, () => 1));
  for (const metric of Object.values(t)) assert.equal(metric.target, null);
});

test("the target is the median of the last 20 merged stories; the 21st oldest is ignored", async () => {
  // Story 1 (oldest) costs 1000 and would move the median if it were counted; stories 2..21 cost 2..21.
  const t = await targetsFor("/repo", sourceOf(21, (i) => (i === 1 ? 1000 : i)));
  // Median of 2..21 is (11 + 12) / 2.
  assert.equal(t.cost.target, 11.5);
  // The actual is the latest story's value.
  assert.equal(t.cost.actual, 21);
});

test("completion's target is one minus the mean share of stories that needed the person", async () => {
  // 10 stories, 2 blocked: the share is 0.2, so completion is 0.8; the latest (s10) is blocked, so actual is 0.
  const t = await targetsFor("/repo", sourceOf(10, () => 1, (i) => i === 3 || i === 10));
  assert.equal(t.completion.target, 0.8);
  assert.equal(t.completion.actual, 0);
});

test("stories without merged_at are left out, and stories with no telemetry rows are left out of the telemetry windows", async () => {
  const base = sourceOf(5, (i) => i * 10);
  const source: TargetSource = {
    stories: (repo) => [
      ...base.stories(repo),
      { initiative: "init", id: "noRows", mergedAt: "2026-11-01T00:00:00.000Z", text: CLEAN },
      { initiative: "init", id: "undated", mergedAt: "", text: CLEAN },
    ],
    telemetry: base.telemetry,
  };
  const t = await targetsFor("/repo", source);
  // Costs 10..50 give a median of 30; the newest story has no rows, so it adds no cost value and actual is s5's 50.
  assert.equal(t.cost.target, 30);
  assert.equal(t.cost.actual, 50);
});

test("the default source reads a repo's initiatives and the telemetry file", async () => {
  const root = mkdtempSync(join(tmpdir(), "targets-"));
  try {
    const stories = join(root, ".harness", "initiatives", "init", "phases", "p1", "stories");
    mkdirSync(stories, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(stories, `s${i}.md`), `---\nid: s${i}\nstatus: merged\nmerged_at: 2026-10-0${i}T00:00:00.000Z\n---\n\n## Outcome\n\n### Merged\n- ok\n`);
    }
    writeFileSync(join(stories, "todo.md"), "---\nid: todo\nstatus: todo\n---\n");
    const file = join(root, "telemetry.jsonl");
    writeFileSync(file, `${[1, 2, 3, 4, 5].map((i) => JSON.stringify(row("2026-10-01T10:00:00.000Z", `a${i}`, "turn", { step: "implement", costUsd: i, story: `s${i}` }))).join("\n")}\n`);

    const t = await targetsFor(root, fileSource(file));

    assert.equal(t.cost.target, 3);
    assert.equal(t.cost.actual, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Costs by story number: ten at 1, then the given tail.
const costs = (tail: number[]) => (i: number) => (i <= 10 ? 1 : tail[i - 11]);

test("3 stories in a row past 1.5x the target before each is a breach that starts at the first of them", async () => {
  // Arrange and act: usual cost 1, then s11..s13 at 2 (each past 1.5).
  const t = await targetsFor("/repo", sourceOf(13, costs([2, 2, 2])));

  // Assert: the streak starts at s11 and the latest three are named.
  assert.equal(t.cost.breach?.since, "s11");
  assert.deepEqual(t.cost.breach?.stories, ["s11", "s12", "s13"]);
  assert.equal(t.errorRate.breach, null);
});

test("2 stories in a row past the target is not a breach", async () => {
  const t = await targetsFor("/repo", sourceOf(12, costs([2, 2])));
  assert.equal(t.cost.breach, null);
  assert.equal(t.cost.actual, 2);
});

test("a story exactly at 1.5x is not past it", async () => {
  const t = await targetsFor("/repo", sourceOf(13, costs([1.5, 1.5, 1.5])));
  assert.equal(t.cost.breach, null);
});

test("a streak that goes on keeps its first story as since; after recovering a new streak has a different since", async () => {
  const longer = await targetsFor("/repo", sourceOf(14, costs([2, 2, 2, 2])));
  assert.equal(longer.cost.breach?.since, "s11");

  const recovered = await targetsFor("/repo", sourceOf(14, costs([2, 2, 2, 1])));
  assert.equal(recovered.cost.breach, null);

  // s11..s13 high, s14 normal, s15..s17 high again.
  const again = await targetsFor("/repo", sourceOf(17, costs([2, 2, 2, 1, 2, 2, 2])));
  assert.equal(again.cost.breach?.since, "s15");
});

test("a story whose own target is null (under 5 before it) is not a breach", async () => {
  // s5 has only s1..s4 before it, so no target; the run is s6, s7 and is too short.
  const t = await targetsFor("/repo", sourceOf(7, (i) => (i >= 5 ? 2 : 1)));
  assert.equal(t.cost.breach, null);
});

test("completion is worse when a story needed the person while the usual share finished is under 1/1.5", async () => {
  // Half the first ten needed the person (usual completion 0.5), then s11..s13 needed the person too.
  const t = await targetsFor("/repo", sourceOf(13, () => 1, (i) => i % 2 === 1 || i > 10));
  assert.equal(t.completion.breach?.since, "s11");

  // Usual completion 1.0 (none blocked before), so three blocked stories in a row are not past the line.
  const usualClean = await targetsFor("/repo", sourceOf(13, () => 1, (i) => i > 10));
  assert.equal(usualClean.completion.breach, null);
});

test("breachEvents gives one event per breached metric, keyed repo:metric:since, with the repo's basename only", async () => {
  const repo = "C:\\Users\\someone\\work\\my-repo";
  const t = await targetsFor(repo, sourceOf(13, costs([2, 2, 2])));

  const events = breachEvents(repo, t, "http://localhost:1/#landed");

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.key, `${repo}:cost:s11`);
  assert.equal(event.title, "Orchestrator: my-repo cost per story off target");
  assert.equal(event.story, repo);
  // Actual, target, the three story ids and the link.
  assert.match(event.body, /actual \$2\.00/);
  assert.match(event.body, /target \$1\.00/);
  assert.match(event.body, /s11, s12, s13/);
  assert.match(event.body, /http:\/\/localhost:1\/#landed/);
  // No path in either body; ntfy gets no link.
  assert.doesNotMatch(event.body, /someone/);
  assert.doesNotMatch(event.ntfyBody, /someone|localhost/);
  assert.match(event.ntfyBody, /my-repo/);
});

test("breachEvents is empty when nothing is in breach", async () => {
  const t = await targetsFor("/repo", sourceOf(12, costs([2, 2])));
  assert.deepEqual(breachEvents("/repo", t, "link"), []);
});

test("a second call with the same story ids and telemetry stat reuses the result; a changed id list or stat recomputes", async () => {
  // Arrange: a source that counts telemetry reads, and a stat the test controls.
  const base = sourceOf(6, (i) => i);
  let telemetryReads = 0;
  let extra: StoryInput[] = [];
  const source: TargetSource = {
    stories: (repo) => [...base.stories(repo), ...extra],
    telemetry: () => {
      telemetryReads++;
      return base.telemetry();
    },
  };
  let stat = { size: 10, mtimeMs: 1 };
  const targets = createRepoTargets({ source, stat: async () => stat });

  // Act and assert: the first call reads, the same inputs again do not.
  const first = await targets("/repo");
  assert.equal(telemetryReads, 1);
  assert.equal(await targets("/repo"), first);
  assert.equal(telemetryReads, 1);

  // A changed stat recomputes.
  stat = { size: 20, mtimeMs: 1 };
  await targets("/repo");
  assert.equal(telemetryReads, 2);
  stat = { size: 20, mtimeMs: 2 };
  await targets("/repo");
  assert.equal(telemetryReads, 3);

  // A changed id list recomputes.
  extra = [{ initiative: "init", id: "s7", mergedAt: "2026-11-01T00:00:00.000Z", text: CLEAN }];
  await targets("/repo");
  assert.equal(telemetryReads, 4);

  // Another repo has its own memo.
  await targets("/other");
  assert.equal(telemetryReads, 5);
  await targets("/repo");
  assert.equal(telemetryReads, 5);
});

test("an edit to a merged story's text recomputes even when ids and the telemetry stat are unchanged", async () => {
  // Arrange: six clean stories, one of which will later gain a Blocked entry in its Outcome.
  const base = sourceOf(6, (i) => i);
  let edited = false;
  const source: TargetSource = {
    stories: (repo) => base.stories(repo).map((s) => (edited && s.id === "s6" ? { ...s, text: BLOCKED } : s)),
    telemetry: base.telemetry,
  };
  const targets = createRepoTargets({ source, stat: async () => ({ size: 1, mtimeMs: 1 }) });
  const before = await targets("/repo");

  // Act
  edited = true;
  const after = await targets("/repo");

  // Assert: the latest story now needed the person.
  assert.notEqual(after, before);
  assert.equal(after.completion.actual, 0);
});

test("targetsLink opens the Landed section on the repo", () => {
  assert.equal(targetsLink("http://127.0.0.1:1/tok/", "C:\\a b"), "http://127.0.0.1:1/tok/?repo=C%3A%5Ca%20b&section=landed");
});

test("a story that carries its phase only counts its own phase's rows; a phaseless row still counts", () => {
  // Arrange: id s1 reused in phase p2; one p1 row, one p2 row, one legacy row with no phase.
  const rows = [
    row("2026-10-01T10:00:00.000Z", "a1", "turn", { step: "implement", costUsd: 7, phase: "p1" }),
    row("2026-10-02T10:00:00.000Z", "a2", "turn", { step: "implement", costUsd: 3, phase: "p2" }),
    row("2026-10-02T11:00:00.000Z", "a3", "turn", { step: "implement", costUsd: 1 }),
  ];

  // Act
  const own = storyMetrics({ ...story(CLEAN), phase: "p2" }, rows);

  // Assert: p1's $7 is left out; the legacy row's $1 still counts.
  assert.equal(own.cost, 4);
});
