import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { PLAIN_CAUSE } from "../shared/block-cause";
import { clockTime } from "../shared/plan-usage";
import type { CardView, LiveView } from "../shared/control-room";
import type { TelemetryRow } from "./context-telemetry";
import { conflictReason } from "../shared/story-method";
import { parseSliceState, type Factory, type FactorySlice } from "../shared/factory";
import type { VerifyRun } from "../shared/verify";
import { appendVerifyRun } from "./verify-store";
import { buildBoard, buildCards, buildRunning, withLive } from "./control-room-board";

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "control-room-board-"));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

// Writes one story file under `<repo>/.harness/initiatives/init/phases/<phase>/stories/`.
function story(phase: string, id: string, fields: Record<string, string>) {
  const dir = join(repo, ".harness", "initiatives", "init", "phases", phase, "stories");
  mkdirSync(dir, { recursive: true });
  const lines = Object.entries({ id, title: `Title of ${id}`, ...fields }).map(([k, v]) => `${k}: ${v}`);
  writeFileSync(join(dir, `${id}.md`), `---\n${lines.join("\n")}\n---\n\nBody.\n`);
  return join(dir, `${id}.md`);
}

const blocked = (kind: string, at: string, extra: Record<string, string> = {}) => ({
  status: "blocked",
  block_kind: kind,
  blocked_at: at,
  blocked_reason: "Spent $99 and secret-marker",
  ...extra,
});

// Two phases; the stuck story in the later phase is older than the one in the earlier phase.
function fixture() {
  story("1-first", "S1", { status: "awaiting-approval" });
  story("1-first", "S2", blocked("cost-cap", "2026-12-01T10:00:00.000Z"));
  story("1-first", "S3", { status: "pr-open", ci: "green", pr: "7" });
  story("1-first", "S4", blocked("stuck", "2026-12-01T09:00:00.000Z", { stuck_signal: "idle" }));
  story("1-first", "S5", blocked("step", "2026-12-01T09:30:00.000Z"));
  story("2-second", "S6", blocked("ci", "2026-12-01T08:00:00.000Z", { pr: "9" }));
  story("2-second", "S7", blocked("stuck", "2026-12-01T08:00:00.000Z", { stuck_signal: "fail-tests" }));
  story("2-second", "S8", blocked("cost-cap-left", "2026-12-01T07:00:00.000Z"));
  story("2-second", "S9", { status: "implementing", secret: "secret-marker" });
}

const row = (story: string, costUsd: number, agentId = "a1"): TelemetryRow =>
  ({ at: "2026-12-01T00:00:00.000Z", agentId, provider: "p", step: "implement", used: null, max: null, event: "turn", story, initiative: "init", costUsd }) as TelemetryRow;

const build = (over: Partial<Parameters<typeof buildCards>[0]> = {}) =>
  buildCards({
    repos: [repo],
    connected: true,
    rows: [row("S2", 4), row("S2", 10.02)],
    baseCap: 10,
    adopted: () => false,
    repoUrls: { [repo]: "https://github.com/o/r" },
    ...over,
  });
const byStory = (cards: CardView[], id: string) => cards.find((c) => c.story?.storyId === id)!;
const labels = (card: CardView) => card.buttons.map((b) => `${b.action}${b.primary ? "*" : ""}`);

test("one card per H1 kind, in order, oldest blocked_at first within a kind; cost-cap-left and running stories have none", () => {
  // Arrange: S7 (phase 2) is older than S4 (phase 1); S8 is left stopped, S9 is implementing.
  fixture();

  // Act
  const cards = build();

  // Assert
  assert.deepEqual(
    cards.map((c) => `${c.kind}:${c.story?.storyId}`),
    ["plan:S1", "cap:S2", "ready-to-merge:S3", "stuck:S7", "stuck:S4", "step-blocked:S5", "ci-gave-up:S6"],
  );
  assert.equal(byStory(cards, "S6").story?.phase, "2-second");
  assert.equal(byStory(cards, "S6").since, "2026-12-01T08:00:00.000Z");
});

test("each card has exactly one primary button, chosen by kind", () => {
  fixture();

  const cards = build();

  for (const card of cards) assert.equal(card.buttons.filter((b) => b.primary).length, 1, card.kind);
  assert.deepEqual(labels(byStory(cards, "S1")), ["approve*"]);
  assert.deepEqual(labels(byStory(cards, "S2")), ["raise-cap*", "raise-cap", "leave"]);
  assert.deepEqual(labels(byStory(cards, "S3")), ["merge*", "open-pr"]);
  assert.deepEqual(labels(byStory(cards, "S4")), ["resume-stuck*", "restart", "pause-story"]);
  assert.deepEqual(labels(byStory(cards, "S5")), ["retry*", "nudge"]);
  assert.deepEqual(labels(byStory(cards, "S6")), ["retry*", "open-pr"]);
  assert.equal(byStory(cards, "S1").buttons[0].label, "Approve plan");
  assert.equal(byStory(cards, "S3").buttons[1].input.pr, 7);
});

test("the Stuck card offers Resume agent, Restart step and an enabled Pause story, and says why the agent stopped", () => {
  fixture();

  const card = byStory(build(), "S4");

  assert.equal(card.sentence, "The agent stopped and is waiting (no edits for a while).");
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.disabled]),
    [
      ["resume-stuck", "Resume agent", true, null],
      ["restart", "Restart step", false, null],
      ["pause-story", "Pause story", false, null],
    ],
  );
  assert.deepEqual(card.buttons[0].input, { repo, initiative: "init", storyId: "S4" });
});

test("step-blocked, given-up step and ci-gave-up cards all have Retry as their primary", () => {
  story("1-first", "A1", blocked("step", "2026-12-01T09:00:00.000Z"));
  story("1-first", "A2", blocked("step", "2026-12-01T09:01:00.000Z", { block_cause: "session-died" }));
  story("1-first", "A3", blocked("ci", "2026-12-01T09:02:00.000Z", { pr: "9" }));

  const cards = build();

  for (const id of ["A1", "A2", "A3"]) {
    const primary = byStory(cards, id).buttons.find((b) => b.primary);
    assert.equal(primary?.action, "retry", id);
    assert.equal(primary?.label, "Retry", id);
  }
});

test("the cap card says what was spent from telemetry; no other card shows a dollar sign", () => {
  fixture();

  const cards = build();

  const cap = byStory(cards, "S2");
  assert.equal(cap.sentence, "Spent $10.02 of $10 cap.");
  assert.deepEqual(cap.cap, { spentUsd: 10.02, capUsd: 10, nextCapUsd: 20 });
  for (const card of cards.filter((c) => c.kind !== "cap")) {
    assert.equal(JSON.stringify(card).includes("$"), false, card.kind);
    assert.equal(card.cap, null);
  }
});

test("a story's own cost_cap_usd is the cap shown", () => {
  story("1-first", "S2", blocked("cost-cap", "2026-12-01T10:00:00.000Z", { cost_cap_usd: "20" }));

  const [card] = build({ rows: [row("S2", 20.5)] });

  assert.equal(card.sentence, "Spent $20.50 of $20 cap.");
  assert.equal(card.cap?.nextCapUsd, 30);
});

test("only allow-listed frontmatter reaches a view", () => {
  fixture();
  story("1-first", "S10", { status: "awaiting-approval", secret: "secret-marker" });

  const json = JSON.stringify(build());

  assert.equal(json.includes("secret-marker"), false);
  assert.equal(json.includes("Spent $99"), false);
  assert.ok(json.includes("S10"));
});

test("a factory-adopted story is shown with every button disabled and the owner named", () => {
  fixture();
  const adoptedPath = story("1-first", "S5", blocked("step", "2026-12-01T09:30:00.000Z"));

  const cards = build({ adopted: (path) => path === adoptedPath });

  const card = byStory(cards, "S5");
  assert.equal(card.ownedByFactory, true);
  assert.deepEqual(
    card.buttons.map((b) => b.disabled),
    card.buttons.map(() => "Owned by the factory; ask the manager."),
  );
  assert.equal(byStory(cards, "S4").ownedByFactory, false);
  assert.equal(byStory(cards, "S4").buttons[0].disabled, null);
});

test("not connected disables the buttons that need Paseo, not the ones that don't", () => {
  fixture();

  const cards = build({ connected: false });

  const disabled = (id: string) => byStory(cards, id).buttons.map((b) => [b.action, b.disabled]);
  assert.deepEqual(disabled("S1"), [["approve", "Not connected"]]);
  assert.deepEqual(disabled("S2"), [["raise-cap", "Not connected"], ["raise-cap", "Not connected"], ["leave", null]]);
  assert.deepEqual(disabled("S3"), [["merge", "Not connected"], ["open-pr", null]]);
  assert.deepEqual(disabled("S6"), [["retry", "Not connected"], ["open-pr", null]]);
  assert.deepEqual(disabled("S4"), [
    ["resume-stuck", "Not connected"],
    ["restart", "Not connected"],
    ["pause-story", null],
  ]);
});

test("a manager-pause story makes a Paused card with Resume primary and no Restart", () => {
  // Arrange: a story the person paused after a step.
  story("1-first", "P1", blocked("manager-pause", "2026-12-01T10:00:00.000Z", { blocked_from: "implementing" }));

  // Act
  const card = byStory(build(), "P1");
  const offline = byStory(build({ connected: false }), "P1");

  // Assert
  assert.equal(card.kind, "paused");
  assert.equal(card.kindLabel, "Paused");
  assert.deepEqual(card.buttons.map((b) => [b.action, b.label, b.primary, b.disabled]), [["resume-manager-pause", "Resume", true, null]]);
  assert.deepEqual(card.buttons[0].input, { repo, initiative: "init", storyId: "P1" });
  assert.equal(offline.buttons[0].disabled, "Not connected");
});

test("a Paused card sorts after the other kinds", () => {
  fixture();
  story("1-first", "P1", blocked("manager-pause", "2026-11-01T10:00:00.000Z"));

  const kinds = build().map((c) => c.kind);

  assert.equal(kinds.at(-1), "paused");
});

test("a running row's pauseAfterStep reads from the story's pause_after_step", () => {
  story("1-first", "A1", { status: "implementing", pause_after_step: "true" });
  story("1-first", "A2", { status: "implementing" });

  const [a1, a2] = buildRunning(inputs());

  assert.equal(a1.pauseAfterStep, true);
  assert.equal(a2.pauseAfterStep, false);
});

// Running rows and the board.
const NOW = new Date("2026-12-09T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const touch = (file: string, at: Date) => utimesSync(file, at, at);

function worktreeWith(name: string, minutesAgo: { state?: number; log?: number }) {
  const dir = join(repo, name);
  mkdirSync(join(dir, ".harness", "logs"), { recursive: true });
  writeFileSync(join(dir, ".harness", "state.md"), "state");
  touch(join(dir, ".harness", "state.md"), ago(minutesAgo.state ?? 100));
  if (minutesAgo.log !== undefined) {
    writeFileSync(join(dir, ".harness", "logs", "a.log"), "log");
    touch(join(dir, ".harness", "logs", "a.log"), ago(minutesAgo.log));
  }
  return dir;
}

const inputs = () => ({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false, now: NOW });

test("running rows carry step, round, start and the newest activity; quiet after 10 minutes", () => {
  const wt = worktreeWith("wt1", { state: 30, log: 3 });
  const file = story("1-first", "R1", { status: "reviewing", step: "review", round: "2", step_started_at: "2026-12-09T11:00:00.000Z", worktree: wt, secret: "secret-marker" });
  touch(file, ago(50));
  const quietWt = worktreeWith("wt2", { state: 11 });
  touch(story("1-first", "R2", { status: "implementing", round: "1", worktree: quietWt }), ago(20));
  story("1-first", "R3", { status: "pr-open", ci: "pending", pr: "5" });
  story("1-first", "R4", { status: "pr-open", ci: "green", pr: "6" });
  story("1-first", "R5", { status: "merged" });

  const running = buildRunning(inputs());

  assert.deepEqual(running.map((r) => r.story.storyId), ["R1", "R2", "R3"]);
  const [r1, r2, r3] = running;
  assert.equal(r1.step, "review");
  assert.equal(r1.round, 2);
  assert.equal(r1.startedAt, "2026-12-09T11:00:00.000Z");
  assert.equal(r1.lastActivityAt, ago(3).toISOString());
  assert.equal(r1.quiet, false);
  assert.equal(r2.startedAt, null);
  assert.equal(r2.lastActivityAt, ago(11).toISOString());
  assert.equal(r2.quiet, true);
  assert.equal(r3.pr, 5);
  assert.equal(r3.ci, "pending");
  assert.ok(!JSON.stringify(running).includes("secret-marker"));
});

test("the board lists initiatives and phases with merged counts, a phase title, and live is null", () => {
  const initDir = join(repo, ".harness", "initiatives", "init");
  story("1-first", "M1", { status: "merged" });
  story("1-first", "M2", { status: "todo" });
  story("1-first", "S1", { status: "awaiting-approval" });
  writeFileSync(join(initDir, "phases", "1-first", "phase.md"), "---\nphase: 1\ntitle: First phase\n---\n");
  writeFileSync(join(initDir, "initiative.md"), "# Initiative: Big one\n");

  const board = buildBoard(inputs());

  assert.equal(board.live, null);
  assert.equal(board.connected, true);
  assert.deepEqual(board.initiatives, [{ repo, slug: "init", title: "Big one", loop: "off" }]);
  assert.equal(board.phases[0].title, "First phase");
  assert.equal(board.phases[0].merged, 1);
  assert.equal(board.phases[0].total, 3);
  assert.equal(board.needsYou[0].story?.phase, "First phase");
  assert.equal(board.running.length, 0);
});

test("the ready-to-merge and ci-gave-up PR buttons carry the PR link; no repo link disables them", () => {
  fixture();

  const linked = build();
  const unlinked = build({ repoUrls: {} });

  assert.equal(byStory(linked, "S3").buttons[1].input.url, "https://github.com/o/r/pull/7");
  assert.equal(byStory(linked, "S6").buttons[1].input.url, "https://github.com/o/r/pull/9");
  assert.equal(byStory(unlinked, "S3").buttons[1].disabled, "No GitHub link for this PR");
});

test("usage pause: a story whose reset passed gets a Resume now card; before the reset it stays in Running with pausedUntil and no card", () => {
  const past = new Date(NOW.getTime() - 5 * 60_000);
  const future = new Date(NOW.getTime() + 40 * 60_000);
  story("1-first", "U1", { status: "implementing", paused_until: past.toISOString(), paused_for: "claude", blocked_at: "2026-12-09T10:00:00.000Z" });
  story("1-first", "U2", { status: "implementing", paused_until: future.toISOString() });
  story("1-first", "U6", { status: "implementing", paused_until: new Date(NOW.getTime() + 90 * 60_000).toISOString(), paused_for: "claude" });
  story("1-first", "U3", { status: "todo", paused_until: past.toISOString() });
  story("1-first", "U4", blocked("step", "2026-12-09T09:00:00.000Z", { paused_until: past.toISOString() }));
  story("1-first", "U5", { status: "merged", paused_until: past.toISOString() });
  const base = { ...inputs(), holdWindow: { label: "9 pm to 6 am", active: false } };

  const board = buildBoard(base);
  const cards = board.needsYou.filter((c) => c.kind === "usage-pause");

  assert.deepEqual(cards.map((c) => c.story?.storyId), ["U1", "U3"]);
  const u1 = cards[0];
  assert.equal(u1.sentence, `Paused for usage limit, reset at ${clockTime(past)}.`);
  assert.deepEqual(u1.buttons.map((b) => `${b.action}:${b.label}:${b.primary}:${b.confirm}`), ["resume-paused:Resume now:true:null"]);
  assert.equal(board.needsYou.find((c) => c.story?.storyId === "U4")?.kind, "step-blocked");
  assert.equal(board.needsYou.some((c) => c.story?.storyId === "U2" || c.story?.storyId === "U5"), false);
  const u2 = board.running.find((r) => r.story.storyId === "U2");
  assert.equal(u2?.pausedUntil, future.toISOString());
  // Once its reset passed the story is a card, not also a Running row.
  assert.equal(board.running.some((r) => r.story.storyId === "U1"), false);

  assert.equal(board.loop.usagePausedUntil, future.toISOString());
  assert.equal(board.loop.holdWindow, "9 pm to 6 am");
  assert.deepEqual(board.loop.usageResumable.map((s) => s.storyId), ["U1", "U3"]);

  const held = buildBoard({ ...base, holdWindow: { label: "9 pm to 6 am", active: true } });
  const button = held.needsYou.find((c) => c.story?.storyId === "U1")!.buttons[0];
  assert.equal(button.label, "Resume now…");
  assert.equal(button.confirm, "hold");

  const off = buildBoard({ ...inputs(), connected: false });
  assert.equal(off.needsYou.find((c) => c.story?.storyId === "U1")!.buttons[0].disabled, "Not connected");
  assert.equal(off.needsYou.find((c) => c.story?.storyId === "U3")!.buttons[0].disabled, null);
  assert.equal(off.loop.holdWindow, null);
});

test("a todo story filed by a review makes a New story card with Keep primary and Hold story; seen or held hides it", () => {
  // Arrange: V16 was filed by V14's review; V17 was already kept, V18 is held, V19 was not filed by a review.
  story("1-first", "V16", { status: "todo", discovered_from: "V14", title: "Handle empty input" });
  story("1-first", "V17", { status: "todo", discovered_from: "V14", discovered_seen: "true" });
  story("1-first", "V18", { status: "todo", discovered_from: "V14", hold: "true" });
  story("1-first", "V19", { status: "todo" });

  // Act
  const cards = build().filter((c) => c.kind === "new-story");

  // Assert
  assert.deepEqual(cards.map((c) => c.story?.storyId), ["V16"]);
  assert.equal(cards[0].sentence, "Review of V14 filed V16: Handle empty input.");
  assert.deepEqual(cards[0].buttons.map((b) => [b.action, b.label, b.primary, b.disabled]), [
    ["keep-story", "Keep", true, null],
    ["hold-story", "Hold story", false, null],
  ]);
  assert.deepEqual(cards[0].buttons[0].input, { repo, initiative: "init", storyId: "V16" });
});

test("a phase with hold: true is held; a phase whose every todo story has blocked_by is legacy held; others are not", () => {
  // Arrange
  const phasesDir = join(repo, ".harness", "initiatives", "init", "phases");
  story("1-flagged", "F1", { status: "todo" });
  writeFileSync(join(phasesDir, "1-flagged", "phase.md"), "---\nphase: 1\nhold: true\n---\n");
  story("2-legacy", "L1", { status: "todo", blocked_by: "hold" });
  story("3-open", "O1", { status: "todo" });
  story("3-open", "O2", { status: "todo", blocked_by: "hold" });
  story("4-done", "D1", { status: "merged" });

  // Act
  const phases = buildBoard(inputs()).phases;

  // Assert
  assert.deepEqual(phases.map((p) => [p.state, p.dir, p.legacyHold]), [
    ["held", "1-flagged", false],
    ["held", "2-legacy", true],
    ["todo", "3-open", false],
    ["done", "4-done", false],
  ]);
});

test("a fully merged phase is done only when acceptance is pass or absent", () => {
  // Arrange: one phase per acceptance value, every story merged
  const phasesDir = join(repo, ".harness", "initiatives", "init", "phases");
  const values: Array<[string, string | null]> = [["1-pend", "pending"], ["2-run", "running"], ["3-gaps", "gaps"], ["4-fail", "failed"], ["5-pass", "pass"], ["6-legacy", null]];
  for (const [phase, acceptance] of values) {
    story(phase, `M-${phase}`, { status: "merged" });
    writeFileSync(join(phasesDir, phase, "phase.md"), `---\nphase: 1\n${acceptance ? `acceptance: ${acceptance}\n` : ""}---\n`);
  }

  // Act
  const phases = buildBoard(inputs()).phases;

  // Assert: not done until a pass; a phase with no acceptance field finished before the check existed
  assert.deepEqual(phases.map((p) => [p.dir, p.state === "done"]), [
    ["1-pend", false],
    ["2-run", false],
    ["3-gaps", false],
    ["4-fail", false],
    ["5-pass", true],
    ["6-legacy", true],
  ]);
});

test("the loop view reports parallel (override wins over the setting), both sources, ready stories, paused, and autoConfirm.parallel", () => {
  // Arrange: loop off; one ready story and one blocked by a dependency; one in flight
  const initDir = join(repo, ".harness", "initiatives", "init");
  story("1-first", "R1", { status: "todo" });
  story("1-first", "R2", { status: "todo", depends_on: "R9" });
  story("1-first", "R3", { status: "implementing" });
  writeFileSync(join(initDir, "initiative.md"), "---\nloop: off\n---\n");

  // Act
  const off = buildBoard({ ...inputs(), parallelSetting: 2, parallelOverride: 3, autoConfirm: { cap: false, round: false, parallel: true } });

  // Assert: off counts as paused, and ready is still counted
  assert.equal(off.loop.parallel, 3);
  assert.equal(off.loop.parallelSetting, 2);
  assert.equal(off.loop.parallelOverride, 3);
  assert.equal(off.loop.ready, 1);
  assert.equal(off.loop.paused, true);
  assert.equal(off.autoConfirm.parallel, true);

  // Act: loop on, no override
  writeFileSync(join(initDir, "initiative.md"), "---\nloop: on\n---\n");
  const on = buildBoard({ ...inputs(), parallelSetting: 2, parallelOverride: null });

  // Assert
  assert.equal(on.loop.parallel, 2);
  assert.equal(on.loop.parallelOverride, null);
  assert.equal(on.loop.paused, false);
});

test("the cap card offers Raise cap to the next cap, Set custom cap and Leave stopped", () => {
  // Arrange: spent $10.02 of a $10 cap, base cap $10.
  fixture();

  // Act
  const card = byStory(build(), "S2");

  // Assert: the primary raises to cap + base behind a cap confirm; the custom button opens the field.
  const ref = { repo, initiative: "init", storyId: "S2" };
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.confirm, b.input]),
    [
      ["raise-cap", "Raise cap to $20…", true, "cap", { ...ref, capUsd: 20 }],
      ["raise-cap", "Set custom cap…", false, null, { ...ref, custom: true }],
      ["leave", "Leave stopped", false, null, ref],
    ],
  );
});

test("a round-limit card sits after the cap card, names the blocking findings and offers three buttons", () => {
  // Arrange: a review block at the round limit, with a worktree state listing two open blocking findings and one done.
  fixture();
  const worktree = join(repo, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  writeFileSync(
    join(worktree, ".harness", "state.md"),
    "## Review findings\n- [ ] blocking: Missing guard\n- [x] blocking: Fixed already\n- [ ] non-blocking: Rename it\n- [ ] blocking: Wrong total\n",
  );
  story("1-first", "R1", {
    ...blocked("step", "2026-12-01T11:00:00.000Z", { step: "review", worktree }),
    blocked_reason: "Review still has 2 blocking findings after 3 rounds; see ## Review findings in the worktree.",
  });

  // Act
  const cards = build();

  // Assert
  const kinds = cards.map((c) => c.kind);
  assert.ok(kinds.indexOf("round-limit") > kinds.indexOf("cap"));
  const card = byStory(cards, "R1");
  assert.equal(card.kind, "round-limit");
  assert.equal(card.sentence, "Review still has 2 blocking findings after 3 rounds.");
  assert.deepEqual(card.round, { findings: ["Missing guard", "Wrong total"] });
  const ref = { repo, initiative: "init", storyId: "R1" };
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.confirm, b.input]),
    [
      ["grant-round", "Grant one more round…", true, "round", ref],
      ["read-findings", "Read findings", false, null, ref],
      ["leave-blocked", "Leave blocked", false, null, ref],
    ],
  );
  // Other cards carry no round data; a step block for another reason stays a plain step-blocked card.
  assert.equal(byStory(cards, "S5").round, null);
  assert.equal(byStory(cards, "S5").kind, "step-blocked");
});

test("the board exposes the auto-confirm switches it is given, and all off by default", () => {
  fixture();
  const inputs = { repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false };

  assert.deepEqual(buildBoard(inputs).autoConfirm, { cap: false, round: false, parallel: false });
  assert.deepEqual(buildBoard({ ...inputs, autoConfirm: { cap: true, round: false, parallel: false } }).autoConfirm, {
    cap: true,
    round: false,
    parallel: false,
  });
});

test("a ready-to-merge card has Merge… as its primary with the merge confirm, and Open PR beside it", () => {
  // Arrange
  story("1-first", "M1", { status: "pr-open", ci: "green", pr: "7" });

  // Act
  const card = byStory(build(), "M1");

  // Assert: Merge needs Paseo (it archives the workspace), so it is disabled when disconnected.
  const ref = { repo, initiative: "init", storyId: "M1" };
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.confirm]),
    [
      ["merge", "Merge…", true, "merge"],
      ["open-pr", "Open PR", false, null],
    ],
  );
  assert.deepEqual(card.buttons[0].input, ref);
  assert.equal(byStory(build({ connected: false }), "M1").buttons[0].disabled, "Not connected");
});

test("a conflict-blocked story makes a pr-conflict card after round-limit, with Fix conflicts (agent)… as its primary", () => {
  // Arrange: a round-limit card and a conflict block (the conflict reason on a pr block).
  story("1-first", "R1", {
    ...blocked("step", "2026-12-01T11:00:00.000Z", { step: "review" }),
    blocked_reason: "Review still has 2 blocking findings after 3 rounds; see ## Review findings in the worktree.",
  });
  story("1-first", "C1", { ...blocked("pr", "2026-12-01T01:00:00.000Z", { pr: "12" }), blocked_reason: conflictReason(12) });
  story("1-first", "S3", { status: "pr-open", ci: "green", pr: "7" });

  // Act
  const cards = build();
  const connectedOff = byStory(build({ connected: false }), "C1");

  // Assert
  assert.deepEqual(cards.map((c) => c.story?.storyId), ["R1", "C1", "S3"]);
  const card = byStory(cards, "C1");
  assert.equal(card.kind, "pr-conflict");
  assert.equal(card.sentence, "PR #12 conflicts with main.");
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.confirm]),
    [
      ["fix-conflicts", "Fix conflicts (agent)…", true, "conflict"],
      ["open-pr", "Open PR", false, null],
      ["pause-story", "Pause story", false, null],
    ],
  );
  assert.equal(card.buttons[1].input.url, "https://github.com/o/r/pull/12");
  // The fixer is an agent, so it needs Paseo.
  assert.equal(connectedOff.buttons[0].disabled, "Not connected");
});

test("a conflict card with a conflict_fixer reads Fixing conflicts and swaps the primary for a View log button, enabled when connected and disabled with the reason when not", () => {
  // Arrange
  story("1-first", "C2", { ...blocked("pr", "2026-12-01T01:00:00.000Z", { pr: "12", conflict_fixer: "agent-42" }), blocked_reason: conflictReason(12) });

  // Act
  const card = byStory(build(), "C2");

  const offline = byStory(build({ connected: false }), "C2");

  // Assert: View log reads the agent's log through the server, so it needs Paseo and says so when it is missing.
  assert.equal(card.kind, "pr-conflict");
  assert.equal(card.sentence, "Fixing conflicts");
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.primary, b.disabled]),
    [
      ["view-log", true, null],
      ["open-pr", false, null],
      ["pause-story", false, null],
    ],
  );
  assert.equal(offline.buttons[0].action, "view-log");
  assert.equal(offline.buttons[0].disabled, "Not connected");
});

// Cycle 5: the Not live card.
const liveView = (over: Partial<LiveView> = {}): LiveView => ({ state: "behind", loaded: "abc123", behind: 3, notLive: ["S1", "S2"], reloadNeeded: false, reason: null, ...over });
const notLiveCards = (live: LiveView | null | undefined) => withLive(buildBoard({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false }), live).needsYou;

test("a live view with merged stories not running makes one Not live card, last, with a count sentence and Update plugin primary", () => {
  // Arrange: a plan card exists too, so "last" means something.
  story("1-first", "P1", { status: "awaiting-approval" });

  // Act
  const cards = notLiveCards(liveView());
  const card = cards[cards.length - 1];

  // Assert
  assert.deepEqual(cards.map((c) => c.kind), ["plan", "not-live"]);
  assert.equal(card.story, null);
  assert.equal(card.sentence, "2 merged stories are not running yet");
  assert.deepEqual(
    card.buttons.map((b) => [b.action, b.label, b.primary, b.confirm, b.disabled]),
    [
      ["update-plugin", "Update plugin…", true, null, null],
      ["show-changes", "Show changes", false, null, null],
    ],
  );
  // The plugin actions take no story ref.
  assert.deepEqual(card.buttons[0].input, {});
});

test("the Not live sentence is singular for one story", () => {
  // Act
  const cards = notLiveCards(liveView({ notLive: ["S1"] }));

  // Assert
  assert.equal(cards[cards.length - 1].sentence, "1 merged story is not running yet");
});

test("no Not live card when live, unknown, nothing is not live, or no live view is given", () => {
  // Arrange: a card from another kind proves cards are still built.
  story("1-first", "P1", { status: "awaiting-approval" });

  // Act / Assert
  for (const live of [liveView({ state: "live", notLive: [] }), liveView({ state: "unknown", notLive: [], reason: "not a checkout" }), liveView({ notLive: [] }), null, undefined]) {
    assert.deepEqual(notLiveCards(live).map((c) => c.kind), ["plan"]);
  }
});

test("after a pull the Not live card says reload the plugin and offers no Update plugin", () => {
  // Arrange
  story("1-first", "P1", { status: "awaiting-approval" });
  const board = buildBoard({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false });

  // Act: the checkout pulled the stories, but the loaded plugin still lacks them
  const card = withLive(board, liveView({ reloadNeeded: true })).needsYou.find((c) => c.kind === "not-live");

  // Assert
  assert.match(card?.sentence ?? "", /reload the plugin in Paseo/i);
  assert.deepEqual(card?.buttons.map((b) => b.action), ["show-changes"]);
});

test("withLive adds the live view and the Not live card to a board built without it, and drops the card when live", () => {
  // Arrange
  story("1-first", "P1", { status: "awaiting-approval" });
  const board = buildBoard({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false });

  // Act
  const behind = withLive(board, liveView());
  const caughtUp = withLive(behind, liveView({ state: "live", notLive: [] }));

  // Assert
  assert.equal(board.live, null);
  assert.deepEqual(behind.needsYou.map((c) => c.kind), ["plan", "not-live"]);
  assert.equal(behind.live?.behind, 3);
  assert.deepEqual(caughtUp.needsYou.map((c) => c.kind), ["plan"]);
});

test("running rows carry the Verify chip for each state, read from the story and the repo's verify block", () => {
  mkdirSync(join(repo, ".orchestrator"), { recursive: true });
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }));
  const A = "abc1234def5678abc1234def5678abc1234def56";
  const B = "fed9876cba5432fed9876cba5432fed9876cba54";
  story("1-first", "V1", { status: "pr-open", ci: "pending", pr: "1", verify: "running", verify_sha: A });
  story("1-first", "V2", { status: "pr-open", ci: "pending", pr: "2", verify: "passed", verify_sha: A, verified_sha: A });
  story("1-first", "V3", { status: "pr-open", ci: "failing", pr: "3", verify: "failed", verify_sha: A });
  story("1-first", "V4", { status: "pr-open", ci: "pending", pr: "4", verify: "running", verify_sha: B, verified_sha: A });
  story("1-first", "V5", { status: "implementing" });

  const rows = buildRunning(inputs());
  const chip = (id: string) => rows.find((r) => r.story.storyId === id)!;

  assert.equal(chip("V1").verifyLabel, "Verifying abc1234");
  assert.equal(chip("V2").verifyLabel, "Verified abc1234");
  assert.equal(chip("V2").verifiedSha, A);
  assert.equal(chip("V3").verifyLabel, "Verify failed");
  assert.equal(chip("V3").verify, "failed");
  assert.equal(chip("V4").verifyLabel, "Re-verifying");
  assert.equal(chip("V5").verifyLabel, null);
});

test("a running row with a PR in a repo with no verify block reads Not verified", () => {
  story("1-first", "N1", { status: "pr-open", ci: "pending", pr: "5" });

  const [row] = buildRunning(inputs());

  assert.equal(row.verifyLabel, "Not verified: no verify commands");
  assert.equal(row.verify, "skipped");
});

test("a runner lost twice is a step-blocked card with that reason and Run Verify again", () => {
  story("1-first", "K3", blocked("step", "2026-12-01T09:00:00.000Z", { pr: "4", blocked_reason: "Verify couldn't run: the runner exited without a result twice" }));

  const card = byStory(build(), "K3");

  assert.equal(card.kind, "step-blocked");
  assert.equal(card.sentence, "Verify couldn't run: the runner exited without a result twice");
  assert.equal(card.buttons[0].label, "Run Verify again");
});

test("a green PR is a ready-to-merge card only when its head is verified; a repo with no verify block is unchanged", () => {
  const A = "abc1234def5678abc1234def5678abc1234def56";
  const B = "fed9876cba5432fed9876cba5432fed9876cba54";
  const kinds = () => build().map((c) => `${c.kind}:${c.story?.storyId}`);
  story("1-first", "G1", { status: "pr-open", ci: "green", pr: "1" });

  assert.deepEqual(kinds(), ["ready-to-merge:G1"]);

  mkdirSync(join(repo, ".orchestrator"), { recursive: true });
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }));
  story("1-first", "G2", { status: "pr-open", ci: "green", pr: "2", verify: "passed", verify_sha: A, verified_sha: A });
  story("1-first", "G3", { status: "pr-open", ci: "green", pr: "3", verify: "running", verify_sha: B, verified_sha: A });

  assert.deepEqual(kinds(), ["ready-to-merge:G2"]);
});

// A verify-failed story: the repo's verify block, the failed run on record, and the story fields.
function failedVerify(id: string, fields: Record<string, string>, over: Partial<VerifyRun> = {}) {
  const sha = "abc1234def5678abc1234def5678abc1234def56";
  mkdirSync(join(repo, ".orchestrator"), { recursive: true });
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), JSON.stringify({ verify: { commands: ["npm test"] } }));
  appendVerifyRun(join(repo, ".harness", "initiatives", "init"), id, {
    sha, tree: "t", ok: false, commands: [{ cmd: "npm test", exit: 1, ms: 5, tail: "boom" }], reason: null, scope: "off",
    storyId: id, trigger: "new-head", base: "origin/main", at: "2026-12-01T10:00:00.000Z", ...over,
  });
  story("1-first", id, { pr: "4", verify: "failed", verify_sha: sha, ...fields });
}

test("a story that gave up on CI because Verify failed has the Verify failed card, not CI gave up", () => {
  failedVerify("F1", blocked("ci", "2026-12-01T09:00:00.000Z"));

  const card = byStory(build(), "F1");

  assert.equal(card.kind, "verify-failed");
  assert.equal(card.kindLabel, "Verify failed");
  assert.equal(card.sentence, "Verify failed at abc1234: `npm test` exited 1");
  assert.deepEqual(labels(card), ["open-verify*", "rerun-verify", "open-pr"]);
  assert.deepEqual(card.buttons.map((b) => b.label), ["Open Verify log", "Run Verify again", "Open PR"]);
});

test("the Verify failed sentence adds root causes and flaky tests when the run has them, and names out-of-plan files for a scope failure", () => {
  const testorch = { flaky: ["a"], groups: [{ cause: "x", tests: ["t"] }, { cause: "y", tests: ["u"] }], failed: 2 };
  failedVerify("F1", blocked("ci", "2026-12-01T09:00:00.000Z"), { testorch });
  failedVerify("F2", blocked("ci", "2026-12-01T09:01:00.000Z"), { commands: [{ cmd: "npm test", exit: 0, ms: 5, tail: "" }], scope: { outOfScope: ["shared/stuck.ts"], explained: [] } });

  const cards = build();

  assert.equal(byStory(cards, "F1").sentence, "Verify failed at abc1234: `npm test` exited 1 (2 root causes, 1 flaky ignored)");
  assert.equal(byStory(cards, "F2").sentence, "Verify failed at abc1234: the story changed files outside its plan: shared/stuck.ts");
});

test("a Verify that couldn't run is a step-blocked card with its reason and Run Verify again, not Retry", () => {
  story("1-first", "K1", blocked("step", "2026-12-01T09:00:00.000Z", { pr: "4", blocked_reason: "Verify couldn't run: could not make the checkout: disk full" }));
  story("1-first", "K2", blocked("step", "2026-12-01T09:01:00.000Z", { pr: "5" }));

  const cards = build();

  assert.equal(byStory(cards, "K1").kind, "step-blocked");
  assert.equal(byStory(cards, "K1").sentence, "Verify couldn't run: could not make the checkout: disk full");
  assert.deepEqual(labels(byStory(cards, "K1")), ["rerun-verify*", "nudge"]);
  assert.equal(byStory(cards, "K1").buttons[0].label, "Run Verify again");
  // Another step block keeps its Retry
  assert.equal(byStory(cards, "K2").sentence, "A step stopped and needs a retry.");
  assert.deepEqual(labels(byStory(cards, "K2")), ["retry*", "nudge"]);
});

test("Verify failed sorts after CI gave up; a CI block with no failed Verify stays CI gave up", () => {
  failedVerify("F1", blocked("ci", "2026-12-01T09:00:00.000Z"));
  story("1-first", "C1", blocked("ci", "2026-12-01T10:00:00.000Z", { pr: "9", verify: "passed" }));

  assert.deepEqual(build().map((c) => `${c.kind}:${c.story?.storyId}`), ["ci-gave-up:C1", "verify-failed:F1"]);
});

test("with Fix CI off, a failed Verify on an open PR gets the card; while Fix CI is working on it there is none", () => {
  const sha = "abc1234def5678abc1234def5678abc1234def56";
  failedVerify("F1", { status: "pr-open", ci: "failing", ci_fix: "skipped", fixed_sha: sha });
  story("1-first", "F2", { status: "pr-open", ci: "failing", pr: "5", verify: "failed", verify_sha: sha });
  story("1-first", "F3", { status: "fixing", ci: "failing", pr: "6", verify: "failed", verify_sha: sha, fixed_sha: sha });

  assert.deepEqual(build().map((c) => `${c.kind}:${c.story?.storyId}`), ["verify-failed:F1"]);
});

// A repo with a second Review block and a story whose second Review signed off one version of the high-risk files.
function secondReviewRepo(id: string, fields: Record<string, string>) {
  mkdirSync(join(repo, ".orchestrator"), { recursive: true });
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), JSON.stringify({ secondReview: { paths: ["server/**"], profile: "opus" } }));
  story("1-first", id, { status: "pr-open", ci: "green", pr: "8", second_review_sha: "1111111aaaa", ...fields });
}
const HEAD = "abc1234def5678abc1234def5678abc1234def56";

test("a green PR with high-risk files changed since the second Review has the second-review-stale card with Run second Review, and no ready-to-merge card", () => {
  // Arrange
  secondReviewRepo("S1", { second_review_stale: "a.ts,b.ts", second_review_stale_sha: HEAD });
  story("1-first", "S2", { status: "pr-open", ci: "green", pr: "9", second_review_sha: "1111111aaaa" });

  // Act
  const cards = build();

  // Assert: a head that was not compared yet holds too
  assert.deepEqual(cards.map((c) => `${c.kind}:${c.story?.storyId}`), ["second-review-stale:S1", "second-review-stale:S2"]);
  const card = byStory(cards, "S1");
  assert.equal(card.kindLabel, "Second Review stale");
  assert.equal(card.sentence, "High-risk files changed since the second Review: a.ts, b.ts");
  assert.deepEqual(labels(card), ["second-review*", "open-pr"]);
  assert.equal(card.buttons[0].label, "Run second Review");
  assert.equal(byStory(cards, "S2").sentence, "High-risk files not yet compared with the second Review");
});

test("once nothing is stale the story is ready to merge again; a repo with no secondReview block is not held", () => {
  secondReviewRepo("S1", { second_review_stale: "", second_review_stale_sha: HEAD });

  assert.deepEqual(build().map((c) => `${c.kind}:${c.story?.storyId}`), ["ready-to-merge:S1"]);
  writeFileSync(join(repo, ".orchestrator", "pipeline.json"), "{}");
  story("1-first", "S3", { status: "pr-open", ci: "green", pr: "3", second_review_sha: "1111111aaaa", second_review_stale: "x.ts", second_review_stale_sha: HEAD });

  assert.deepEqual(build().map((c) => `${c.kind}:${c.story?.storyId}`), ["ready-to-merge:S1", "ready-to-merge:S3"]);
});

test("a running second Review says so with View log as primary, and the stale list does not show", () => {
  secondReviewRepo("S1", { second_review_stale: "a.ts", second_review_stale_sha: HEAD, second_review_recheck: "agent-9" });

  const card = byStory(build(), "S1");

  assert.equal(card.kind, "second-review-stale");
  assert.equal(card.sentence, "Second Review is running on abc1234");
  assert.deepEqual(labels(card), ["view-log*", "open-pr"]);
  assert.equal(card.buttons[0].input.agentId, "agent-9");
});

test("a second Review that found issues says how many, with Read findings primary and Run second Review beside it", () => {
  secondReviewRepo("S1", { second_review_stale: "a.ts", second_review_stale_sha: HEAD, second_review_findings: "2" });

  const card = byStory(build(), "S1");

  assert.equal(card.sentence, "Second Review found 2 issues at abc1234");
  assert.deepEqual(labels(card), ["read-findings*", "second-review", "open-pr"]);
});

test("a blocked card shows its cause in plain words, and none when the story has no cause", () => {
  // Arrange
  fixture();
  story("1-first", "S6", blocked("stuck", "2026-12-01T09:30:00.000Z", { block_cause: "same-test-failing" }));
  story("1-first", "S7", blocked("step", "2026-12-01T09:31:00.000Z"));

  // Act
  const cards = build();

  // Assert
  assert.equal(byStory(cards, "S6").cause, PLAIN_CAUSE["same-test-failing"]);
  assert.equal(byStory(cards, "S7").cause, null);
});

test("a story that is no longer blocked shows no cause even if a stale block_cause is left on it", () => {
  // Arrange
  fixture();
  story("1-first", "S8", { status: "awaiting-approval", block_cause: "permission" });

  // Act
  const cards = build();

  // Assert
  assert.equal(byStory(cards, "S8").kind, "plan");
  assert.equal(byStory(cards, "S8").cause, null);
});

test("the cap card's spent counts only its own phase's rows when story ids repeat across phases", () => {
  // Arrange: S2 is capped in 1-first; an earlier phase's S2 (same id) spent $7 and this phase's spent $11.
  story("1-first", "S2", blocked("cost-cap", "2026-12-01T10:00:00.000Z"));
  const tagged = (phase: string, costUsd: number, agentId: string) => ({ ...row("S2", costUsd, agentId), phase });

  // Act
  const [card] = build({ rows: [tagged("0-older", 7, "a-old"), tagged("1-first", 11, "a-new")] });

  // Assert: the other phase's $7 is not added in.
  assert.equal(card.sentence, "Spent $11.00 of $10 cap.");
  assert.equal(card.cap?.spentUsd, 11);
});

test("a running story's owner is factory when adopted, external when an outside pipeline runs it, else loop", () => {
  const adoptedPath = story("1-first", "O1", { status: "implementing" });
  const externalPath = story("1-first", "O2", { status: "implementing" });
  story("1-first", "O3", { status: "implementing" });

  const running = buildRunning({ ...inputs(), adopted: (path) => path === adoptedPath, external: (path) => path === externalPath });

  assert.deepEqual(running.map((r) => [r.story.storyId, r.owner]), [["O1", "factory"], ["O2", "external"], ["O3", "loop"]]);
});

const factorySlice = (id: string, mission: string, fields: Record<string, string>): FactorySlice => ({ id, mission, state: parseSliceState(fields), spec: "", design: "", proof: "" });
const factoryWith = (...slices: FactorySlice[]): Factory => ({
  project: "",
  manager: { agent: "", model: "", paths: [], promptMinutes: 10, seatRoute: { ladder: true, small: true, r2: true } },
  culture: "",
  seats: [],
  missions: [{ id: "m-alpha", outcome: "Ship the alpha.\nMore detail.", manager: "", repo: "", slices }],
});
const alphaFactory = () =>
  factoryWith(
    factorySlice("s-one", "m-alpha", { run: "on", phase: "build", seat: "builder" }),
    factorySlice("s-ext", "m-alpha", { run: "on", pipeline: "external", phase: "test", seat: "tester" }),
    factorySlice("s-idle", "m-alpha", { run: "off" }),
  );

test("the board lists a factory mission with only its running slices, the first line of its outcome as the outcome", () => {
  const board = buildBoard({ ...inputs(), factory: alphaFactory() });

  assert.deepEqual(board.factory, [{ id: "m-alpha", outcome: "Ship the alpha.", slices: [{ id: "s-one", phase: "build", seat: "builder" }] }]);
});

test("with no live story run the board's running is empty and the factory mission is still listed", () => {
  const board = buildBoard({ ...inputs(), factory: alphaFactory() });

  assert.deepEqual(board.running, []);
  assert.equal(board.factory.length, 1);
});

test("with no factory the board's factory list is empty", () => {
  assert.deepEqual(buildBoard(inputs()).factory, []);
});

test("an adopted live story is under its mission only when its slice is listed there; one held at ready: ci stays a pipeline row", () => {
  const listedPath = story("1-first", "A1", { status: "implementing" });
  const heldPath = story("1-first", "A2", { status: "implementing" });

  const running = buildRunning({ ...inputs(), adopted: () => true, listed: (path) => path === listedPath });

  assert.deepEqual(running.map((r) => [r.story.storyId, r.underMission]), [["A1", true], ["A2", false]]);
  assert.notEqual(heldPath, listedPath);
});

test("a live external slice's story is a pipeline run labelled external and is not listed under its mission", () => {
  story("1-first", "L1", { status: "implementing" });
  const externalPath = story("1-first", "E1", { status: "reviewing" });

  const board = buildBoard({ ...inputs(), factory: alphaFactory(), external: (path) => path === externalPath });

  assert.deepEqual(board.running.map((r) => [r.story.storyId, r.owner]), [["E1", "external"], ["L1", "loop"]]);
  assert.deepEqual(board.factory[0].slices.map((s) => s.id), ["s-one"]);
});
