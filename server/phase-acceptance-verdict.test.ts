import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { phaseMeta } from "./initiative-loop/common";
import { createContext } from "./initiative-loop/context";
import { advance } from "./initiative-loop/steps";
import { alertEvents } from "./alerts";
import { UNREADABLE, acceptanceConfig, finishAcceptance, markAcceptanceDue, phaseAlertStory, readVerdict, runAcceptance } from "./phase-acceptance";
import { readSection } from "../shared/story-method";
import type { LoopTurnEnded } from "../shared/loop-host";

const roots: string[] = [];
after(() => roots.forEach((root) => { rmSync(root, { recursive: true, force: true }); }));

// One initiative with one phase of merged stories, and a check running as agent a1.
function setup(extraMeta = "") {
  const dir = mkdtempSync(join(tmpdir(), "phase-verdict-"));
  roots.push(dir);
  const phaseDir = join(dir, "phases", "1-p");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(dir, "initiative.md"), "---\ntitle: T\n---\n");
  writeFileSync(join(phaseDir, "phase.md"), `---\nphase: 1\nacceptance: running\nacceptance_agent: a1\n${extraMeta}---\nGoal.\n`);
  ["S1", "S2"].forEach((id, i) => { writeFileSync(join(phaseDir, "stories", `0${i + 1}-s.md`), `---\nid: ${id}\nstatus: merged\n---\n`); });
  return { phaseDir, init: { root: dir, slug: "t", dir } };
}

const message = (text: string) => ({ type: "assistant_message", text });
const plan = (text: string) => ({ type: "tool_call", status: "completed", detail: { type: "plan", text } });
const turn = (...items: object[]): LoopTurnEnded => ({ agentId: "a1", outcome: { kind: "completed" }, timeline: [{ type: "user_message", text: "check" }, ...items] }) as LoopTurnEnded;
const phaseText = (phaseDir: string) => readFileSync(join(phaseDir, "phase.md"), "utf8");

// The shape agent 3db8306b answered with: the verdict sat in a plan block after a message that only announced it.
const PHASE3 = turn(
  message("Wiring checks out. Writing up the verdict now."),
  { type: "tool_call", status: "completed", detail: { type: "write", filePath: "plan.md" } },
  plan(["## Verdict", "", "Result: gaps", "", "- Gap: Alert never sent — blocked stories raise no alert", "- Gap: Count not reset — the tally survives a merge", "", "Everything else:", "- Retry works", "- Cap is honoured"].join("\n")),
);

test("the Phase 3 reply, with its verdict in a plan block, files the gaps and two todo stories", async () => {
  // Arrange
  const { phaseDir, init } = setup();

  // Act
  await finishAcceptance(init, phaseDir, PHASE3);

  // Assert: a lost verdict was the bug, so both gaps must reach phase.md and the story folder
  assert.equal(phaseMeta(phaseDir).acceptance, "gaps");
  const section = readSection(phaseText(phaseDir), "Acceptance");
  assert.match(section, /Alert never sent/);
  assert.match(section, /Count not reset/);
  const todo = readStoryFiles(phaseDir).filter((story) => story.meta.status === "todo");
  assert.equal(todo.length, 2);
});

test("readVerdict reads the verdict from a plan block, an assistant message, or the newest of several", () => {
  // Arrange, Act, Assert: the Phase 3 shape, a verdict only in the plan block
  assert.equal(readVerdict(turn(plan("Result: pass")))?.trim(), "Result: pass");
  // The ordinary shape must keep working: a verdict in the assistant message
  assert.equal(readVerdict(turn(message("Result: pass")))?.trim(), "Result: pass");
  // A closing remark after the plan block must not hide the verdict
  assert.equal(readVerdict(turn(plan("Result: pass"), message("Done.")))?.trim(), "Result: pass");
  // A changed mind: two verdicts, the newest wins
  assert.equal(readVerdict(turn(message("Result: gaps\n- Gap: A — b"), plan("Result: pass")))?.trim(), "Result: pass");
});

test("readVerdict falls back to the newest text, and is null when the turn said nothing", () => {
  // No verdict anywhere: the newest text is returned so the reason can quote it
  assert.equal(readVerdict(turn(message("first"), plan("second")))?.trim(), "second");
  // A turn of tool calls only has nothing to read, and must not throw
  assert.equal(readVerdict(turn({ type: "tool_call", detail: { type: "read", filePath: "x" } })), null);
  assert.equal(readVerdict(turn()), null);
});

test("readVerdict on a projected history of two earlier turns returns this turn's verdict", () => {
  // Arrange: Paseo returns the whole history oldest first; the older turns reached other verdicts
  const history = {
    agentId: "a1",
    outcome: { kind: "completed" },
    timeline: [
      { type: "user_message", text: "check 1" },
      message("Result: gaps\n- Gap: Old one — stale"),
      { type: "user_message", text: "check 2" },
      message("Result: gaps\n- Gap: Old two — stale"),
      { type: "user_message", text: "check 3" },
      message("Result: pass"),
    ],
  } as LoopTurnEnded;

  // Act, Assert: this turn's verdict, not an older gap
  assert.equal(readVerdict(history)?.trim(), "Result: pass");
});

// --- No plan tool -----------------------------------------------------------------------------------------------

// A loop context over a fake host, for the runs that start (or must not start) the acceptance agent.
function started(acceptance: string, extra: Record<string, string> = {}) {
  const { phaseDir, init } = setup();
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance, acceptance_agent: null, ...extra });
  const fake = fakeLoopHost([]);
  const ctx = createContext({
    readConfig: async () => DEFAULT_LOOP_CONFIG,
    readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
    readInitials: async () => null,
    readAdopted: () => new Set(),
    readFactoryRoot: async () => null,
    registryFile: join(init.root, "registry.json"),
  });
  ctx.host = fake.host;
  return { ...fake, ctx, phaseDir, init, run: () => runAcceptance(ctx, fake.host, DEFAULT_LOOP_CONFIG, init, phaseDir) };
}

test("the acceptance agent starts with no plan tool and is told not to call ExitPlanMode", async () => {
  // Arrange
  const { run, created } = started("pending");

  // Act
  await run();

  // Assert: plan mode is what hid the Phase 3 verdict inside a plan block; the review step's provider decides which mode replaces it
  assert.equal(created.length, 1);
  const provider = created[0].config?.provider.split("/")[0];
  assert.equal(created[0].config?.modeId, provider === "claude" ? "default" : "ask");
  assert.match(created[0].prompt ?? "", /do not call ExitPlanMode/i);
});

test("acceptanceConfig runs Claude in default mode, with no plan tool", () => {
  // Plan mode is what offers ExitPlanMode, so a plan-mode config must come out as default
  assert.equal(acceptanceConfig({ ...FALLBACK_AGENT_CONFIG, modeId: "plan" }).modeId, "default");
});

test("acceptanceConfig runs Cursor in ask mode and leaves other providers alone", () => {
  // Cursor has no default mode, so it asks; any other provider's config must pass through untouched
  assert.equal(acceptanceConfig({ ...FALLBACK_AGENT_CONFIG, provider: "cursor" }).modeId, "ask");
  const other = { ...FALLBACK_AGENT_CONFIG, provider: "codex", modeId: "full-access" };
  assert.deepEqual(acceptanceConfig(other), other);
});

// --- Retry once, then block ----------------------------------------------------------------------------------

const CAP = DEFAULT_LOOP_CONFIG.maxRetries;
const noGapLines = () => turn(message("Result: gaps\nnothing listed"));
const unreadable = (agentId = "a1") => ({ ...turn(message("Looks fine to me.")), agentId }) as LoopTurnEnded;

test("a reply with no verdict retries once with a fresh agent, then blocks the phase with bad-output", async () => {
  // Arrange: a running check, the loop on
  const { ctx, host, created, phaseDir, init } = started("running", { acceptance_agent: "a1" });
  writeFrontmatter(join(init.dir, "initiative.md"), { loop: "on" });
  assert.equal(CAP, 2);

  // Act 1: the first unreadable reply
  await finishAcceptance(init, phaseDir, unreadable(), CAP);

  // Assert 1: counted as attempt 1 and sent back for a new check, not failed
  assert.deepEqual([phaseMeta(phaseDir).acceptance, phaseMeta(phaseDir).cause_tally], ["pending", "bad-output:1"]);

  // Act 2: the next tick starts a new agent
  await advance(ctx, host, DEFAULT_LOOP_CONFIG, init);
  assert.equal(created.length, 1);
  assert.equal(phaseMeta(phaseDir).acceptance, "running");

  // Act 3: the second unreadable reply, from the new agent
  await finishAcceptance(init, phaseDir, unreadable("n1"), CAP);

  // Assert 3: blocked with the cause, a time and the reason for the person
  const meta = phaseMeta(phaseDir);
  assert.deepEqual([meta.acceptance, meta.block_cause, meta.cause_tally], ["blocked", "bad-output", "bad-output:2"]);
  assert.ok(!Number.isNaN(Date.parse(meta.blocked_at)));
  assert.match(readSection(phaseText(phaseDir), "Acceptance"), /no `Result: pass` or `Result: gaps` line/);

  // Assert 4: a blocked phase starts nothing and says why
  const reason = await advance(ctx, host, DEFAULT_LOOP_CONFIG, init);
  assert.equal(created.length, 1);
  assert.match(reason.reason, /acceptance blocked: .*Result/);
});

test("Result: gaps with no gap lines is unreadable too, and takes the retry path", async () => {
  // Arrange
  const { phaseDir, init } = setup();

  // Act
  await finishAcceptance(init, phaseDir, noGapLines(), CAP);

  // Assert: a gaps verdict that lists nothing can file no story, so it is retried, not failed
  assert.deepEqual([phaseMeta(phaseDir).acceptance, phaseMeta(phaseDir).cause_tally], ["pending", "bad-output:1"]);
  assert.equal(readStoryFiles(phaseDir).filter((story) => story.meta.status === "todo").length, 0);
});

test("runAcceptance on a blocked phase starts no agent and returns the reason", async () => {
  // Arrange
  const { run, created, phaseDir } = started("blocked");
  writeFileSync(join(phaseDir, "phase.md"), `${phaseText(phaseDir)}\n## Acceptance\n\nThe reply was unreadable.\n`);

  // Act
  const reason = await run();

  // Assert
  assert.equal(created.length, 0);
  assert.match(reason, /acceptance blocked: The reply was unreadable/);
});

for (const [name, outcome, why] of [
  ["a failed turn", { kind: "failed", message: "boom" }, /boom/],
  ["a canceled turn", { kind: "canceled" }, /stopped/],
] as const) {
  test(`${name} still fails the check, with no retry`, async () => {
    // Arrange
    const { phaseDir, init } = setup();

    // Act: even a turn that says "Result: pass" fails when it did not finish
    await finishAcceptance(init, phaseDir, { ...turn(message("Result: pass")), outcome } as LoopTurnEnded, CAP);

    // Assert
    assert.equal(phaseMeta(phaseDir).acceptance, "failed");
    assert.match(readSection(phaseText(phaseDir), "Acceptance"), why);
    assert.equal(phaseMeta(phaseDir).cause_tally, undefined);
  });
}

// --- One alert -----------------------------------------------------------------------------------------------

test("a blocked phase raises exactly one alert naming the phase and bad-output, with a stable key", async () => {
  // Arrange: a phase blocked by two unreadable replies
  const { phaseDir, init } = setup();
  await finishAcceptance(init, phaseDir, unreadable(), CAP);
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance_agent: "a1", acceptance: "running" });
  await finishAcceptance(init, phaseDir, unreadable(), CAP);

  // Act
  const story = phaseAlertStory(phaseDir);
  const first = alertEvents("t", story!, "link");
  const second = alertEvents("t", phaseAlertStory(phaseDir)!, "link");

  // Assert
  assert.equal(first.length, 1);
  assert.match(first[0].body, /Phase 1/);
  assert.match(first[0].body, /output was unusable/);
  assert.equal(second[0].key, first[0].key);
});

test("a phase that is not blocked raises no alert", () => {
  const { phaseDir } = setup();
  assert.equal(phaseAlertStory(phaseDir), null);
});

// --- Legacy re-check and the pass guard ------------------------------------------------------------------------

const withReason = (phaseDir: string, why: string) => writeFileSync(join(phaseDir, "phase.md"), `${phaseText(phaseDir)}\n## Acceptance\n\n${why}\n`);

test("a failed phase whose reason is the unreadable-reply text is re-checked once, then a second unreadable reply blocks it", async () => {
  // Arrange: the state Phase 3 was left in before this story
  const { run, created, phaseDir, init } = started("failed");
  withReason(phaseDir, UNREADABLE);

  // Act
  await run();

  // Assert: counted as attempt 1, and a new agent is checking
  assert.equal(created.length, 1);
  assert.deepEqual([phaseMeta(phaseDir).acceptance, phaseMeta(phaseDir).cause_tally], ["running", "bad-output:1"]);

  // Act 2: that check is unreadable too
  await finishAcceptance(init, phaseDir, unreadable("n1"), CAP);

  // Assert 2: blocked, not failed again
  assert.equal(phaseMeta(phaseDir).acceptance, "blocked");
});

test("a failed phase with any other reason stays failed and starts nothing", async () => {
  // Arrange
  const { run, created, phaseDir } = started("failed");
  withReason(phaseDir, "The acceptance agent's turn failed: boom.");

  // Act
  const reason = await run();

  // Assert
  assert.equal(created.length, 0);
  assert.equal(phaseMeta(phaseDir).acceptance, "failed");
  assert.match(reason, /acceptance failed: .*boom/);
});

test("a failed phase that was already re-checked for bad-output is not re-checked again", async () => {
  // Arrange: the unreadable text, but the tally already holds the re-check
  const { run, created, phaseDir } = started("failed", { cause_tally: "bad-output:1" });
  withReason(phaseDir, UNREADABLE);

  // Act
  await run();

  // Assert
  assert.equal(created.length, 0);
  assert.equal(phaseMeta(phaseDir).acceptance, "failed");
});

test("a merged phase at pass is left byte for byte as it is, with no agent, even with old failure text", async () => {
  // Arrange: Phase 3's real case, set to pass by hand over the old failure text
  const { ctx, host, created, phaseDir, init } = started("pass");
  withReason(phaseDir, UNREADABLE);
  writeFrontmatter(join(init.dir, "initiative.md"), { loop: "on" });
  const before = phaseText(phaseDir);

  // Act
  await advance(ctx, host, DEFAULT_LOOP_CONFIG, init);

  // Assert
  assert.equal(phaseText(phaseDir), before);
  assert.equal(created.length, 0);
});

// --- Reset the count -------------------------------------------------------------------------------------------

const STALE = { cause_tally: "idle:1,bad-output:1", block_cause: "bad-output", blocked_at: "2026-01-01T00:00:00Z" };

for (const [name, text] of [["a pass", "Result: pass"], ["gaps", "Result: gaps\n- Gap: A — b"]] as const) {
  test(`${name} clears the bad-output count and block cause, and keeps other counts`, async () => {
    // Arrange: a pass also files a Summary, so it reads a temp home, no telemetry and no `gh`
    const { phaseDir, init } = setup();
    writeFrontmatter(join(phaseDir, "phase.md"), STALE);
    const home = mkdtempSync(join(tmpdir(), "phase-verdict-home-"));
    roots.push(home);

    // Act
    await finishAcceptance(init, phaseDir, turn(message(text)), CAP, { home, telemetryFile: join(home, "none.jsonl"), gh: async () => "" });

    // Assert
    assert.equal(phaseMeta(phaseDir).cause_tally, "idle:1");
    assert.equal(phaseMeta(phaseDir).block_cause, undefined);
    assert.equal(phaseMeta(phaseDir).blocked_at, undefined);
    assert.equal(phaseText(phaseDir).includes("## Summary"), name === "a pass");
  });
}

test("a new merge key clears the bad-output count and block cause, so the next check starts clean", () => {
  // Arrange: a blocked phase, then a gap story merges
  const { phaseDir } = setup();
  writeFrontmatter(join(phaseDir, "phase.md"), { ...STALE, acceptance: "blocked", acceptance_for: "S1@old" });
  const story = readStoryFiles(phaseDir).find((item) => item.id === "S2")!;
  writeFrontmatter(story.path, { merged_at: "2026-02-03T04:05:06Z" });

  // Act
  markAcceptanceDue(phaseDir, story);

  // Assert
  const meta = phaseMeta(phaseDir);
  assert.deepEqual([meta.acceptance, meta.cause_tally, meta.block_cause, meta.blocked_at], ["pending", "idle:1", undefined, undefined]);
});
