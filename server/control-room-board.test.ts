import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { CardView } from "../shared/control-room";
import type { TelemetryRow } from "./context-telemetry";
import { buildBoard, buildCards, buildRunning } from "./control-room-board";

let repo: string;
beforeEach(() => void (repo = mkdtempSync(join(tmpdir(), "control-room-board-"))));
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
  story("1-first", "S4", blocked("stuck", "2026-12-01T09:00:00.000Z"));
  story("1-first", "S5", blocked("step", "2026-12-01T09:30:00.000Z"));
  story("2-second", "S6", blocked("ci", "2026-12-01T08:00:00.000Z", { pr: "9" }));
  story("2-second", "S7", blocked("stuck", "2026-12-01T08:00:00.000Z"));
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
  assert.deepEqual(labels(byStory(cards, "S2")), ["leave*"]);
  assert.deepEqual(labels(byStory(cards, "S3")), ["open-pr*"]);
  assert.deepEqual(labels(byStory(cards, "S4")), ["restart*", "nudge"]);
  assert.deepEqual(labels(byStory(cards, "S5")), ["retry*", "nudge"]);
  assert.deepEqual(labels(byStory(cards, "S6")), ["retry*", "open-pr"]);
  assert.equal(byStory(cards, "S1").buttons[0].label, "Approve plan");
  assert.equal(byStory(cards, "S4").buttons[0].label, "Restart from handoff");
  assert.deepEqual(byStory(cards, "S4").buttons[0].input, { repo, initiative: "init", storyId: "S4" });
  assert.equal(byStory(cards, "S3").buttons[0].input.pr, 7);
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
  assert.deepEqual(disabled("S2"), [["leave", null]]);
  assert.deepEqual(disabled("S3"), [["open-pr", null]]);
  assert.deepEqual(disabled("S6"), [["retry", "Not connected"], ["open-pr", null]]);
  assert.deepEqual(disabled("S4"), [["restart", "Not connected"], ["nudge", "Not connected"]]);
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

  assert.equal(byStory(linked, "S3").buttons[0].input.url, "https://github.com/o/r/pull/7");
  assert.equal(byStory(linked, "S6").buttons[1].input.url, "https://github.com/o/r/pull/9");
  assert.equal(byStory(unlinked, "S3").buttons[0].disabled, "No GitHub link for this PR");
});
