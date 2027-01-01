import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { sliceDir } from "./factory-layout";
import {
  STUCK_HOLD,
  factorySeatBlocked,
  checkLines,
  failsOnBase,
  failureLines,
  failureSignature,
  humanOnlyReason,
  sameFailure,
  shipProvenLines,
  shipProvenRefusal,
  openFindings,
  missionStuckCaps,
  noteFailedRound,
  hasBlockingFinding,
  noteRespawn,
  roundCapGate,
  stuckHoldGate,
} from "./factory-stuck-cap";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

// A factory with one slice; `mission` is the mission.md frontmatter (none: no caps).
function setup({ mission = "round_cap: 3", state = "", kind = "ship", phase = "build", proof = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "stuck-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", "m1", "mission.md"), `${mission ? `---\n${mission}\n---\n` : ""}Outcome: one slice lands.\n`);
  const dir = sliceDir(root, "m1", "s1");
  put(join(dir, "spec.md"), "Add the widget.\n");
  put(join(dir, "proof.md"), proof);
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: on\nkind: ${kind}\nworktree: ${worktree}\n${state}\n---\n`);
  return { root, worktree, dir, stateFile: join(dir, "state.md") };
}

const readSlice = (_root: string, dir: string): FactorySlice => ({
  id: "s1",
  mission: "m1",
  state: parseSliceState(frontmatter(readFileSync(join(dir, "state.md"), "utf8"))),
  spec: "Add the widget.",
  design: "",
  proof: readFileSync(join(dir, "proof.md"), "utf8"),
});

const fields = (stateFile: string) => frontmatter(readFileSync(stateFile, "utf8"));

function lines() {
  const said: string[] = [];
  return { said, ports: { steer: async (line: string) => void said.push(line) } };
}

test("caps are on by default unless mission disables round_cap", () => {
  const defaulted = setup({ mission: "" });
  assert.deepEqual(missionStuckCaps(defaulted.root, "m1"), { rounds: 3, respawns: 2, scoutReviews: 2 });
  const disabled = setup({ mission: "round_cap: off" });
  assert.equal(missionStuckCaps(disabled.root, "m1"), null);
  const disabledZero = setup({ mission: "round_cap: 0" });
  assert.equal(missionStuckCaps(disabledZero.root, "m1"), null);
  const disabledFalse = setup({ mission: "round_cap: false" });
  assert.equal(missionStuckCaps(disabledFalse.root, "m1"), null);
  const on = setup({ mission: "round_cap: 3\nrespawn_cap: 4" });
  assert.deepEqual(missionStuckCaps(on.root, "m1"), { rounds: 3, respawns: 4, scoutReviews: 2 });
});

test("when round_cap is explicitly disabled nothing is counted or held", async () => {
  const { root, dir, stateFile } = setup({ mission: "round_cap: off" });
  for (let i = 0; i < 5; i++) noteFailedRound(root, readSlice(root, dir), "test");
  assert.equal(fields(stateFile).failed_rounds, undefined);
  assert.equal(await roundCapGate(root, readSlice(root, dir), {}), null);
  assert.equal(await noteRespawn(root, readSlice(root, dir), {}), null);
});

test("the third failed round holds the slice as stuck, writes stuck.md and tells the manager once", async () => {
  const { root, dir, stateFile, worktree } = setup({ proof: "# proof\n\n- builder round 1: login form renders\n- build-done\n" });
  writeFileSync(join(worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-failed\nlogin submit returns 500\n");
  const { said, ports } = lines();
  noteFailedRound(root, readSlice(root, dir), "test");
  noteFailedRound(root, readSlice(root, dir), "review");
  assert.equal(await roundCapGate(root, readSlice(root, dir), ports), null, "two failed rounds still allow a third");
  noteFailedRound(root, readSlice(root, dir), "block");
  const result = await roundCapGate(root, readSlice(root, dir), ports);
  assert.deepEqual(result, { kind: "waiting", slice: "s1", why: "it is stuck (rounds)" });
  const after = fields(stateFile);
  assert.equal(after.run, "off");
  assert.equal(after.hold, STUCK_HOLD);
  assert.equal(after.stuck_reason, "rounds");
  const report = readFileSync(join(dir, "stuck.md"), "utf8");
  assert.match(report, /Reason: rounds: 3 failed rounds \(cap 3\)/);
  assert.match(report, /login form renders/);
  assert.match(report, /- QA: login submit returns 500/);
  assert.match(report, /resolve: retry/);
  assert.equal(said.length, 1);
  assert.match(said[0], /Slice s1 is stuck \(rounds\).*Default: ship the proven part/);
});

test("a scout whose evidence pack fails review twice is held for a human capture", async () => {
  const { root, dir, stateFile } = setup({ kind: "scout" });
  const { ports } = lines();
  noteFailedRound(root, readSlice(root, dir), "review");
  assert.equal(await roundCapGate(root, readSlice(root, dir), ports), null);
  noteFailedRound(root, readSlice(root, dir), "review");
  const result = await roundCapGate(root, readSlice(root, dir), ports);
  assert.equal(result?.kind, "waiting");
  assert.equal(fields(stateFile).stuck_reason, "needs-human");
  assert.match(readFileSync(join(dir, "stuck.md"), "utf8"), /Capture the behavior by hand/);
});

test("restarts are capped per round, and a new round starts the count over", async () => {
  const { root, dir, stateFile } = setup({ state: "stall: seat idle 10+ minutes without a phase change" });
  const { ports } = lines();
  assert.equal(await noteRespawn(root, readSlice(root, dir), ports), null);
  assert.equal(await noteRespawn(root, readSlice(root, dir), ports), null);
  noteFailedRound(root, readSlice(root, dir), "test");
  assert.equal(fields(stateFile).respawns, undefined, "a failed round clears the restart count");
  assert.equal(await noteRespawn(root, readSlice(root, dir), ports), null);
  assert.equal(await noteRespawn(root, readSlice(root, dir), ports), null);
  const result = await noteRespawn(root, readSlice(root, dir), ports);
  assert.equal(result?.kind, "waiting");
  assert.equal(fields(stateFile).stuck_reason, "stalls");
  assert.match(readFileSync(join(dir, "stuck.md"), "utf8"), /Last stall: seat idle 10\+ minutes/);
});

test("a held slice waits even at run: on; resolve: retry releases it for exactly one more round", async () => {
  const { root, dir, stateFile } = setup();
  const { ports } = lines();
  for (let i = 0; i < 3; i++) noteFailedRound(root, readSlice(root, dir), "test");
  await roundCapGate(root, readSlice(root, dir), ports);
  writeFrontmatter(stateFile, { run: "on" });
  assert.deepEqual(await stuckHoldGate(root, readSlice(root, dir)), { kind: "waiting", slice: "s1", why: "it is held as stuck (rounds)" });

  writeFrontmatter(stateFile, { resolve: "retry" });
  assert.equal(await stuckHoldGate(root, readSlice(root, dir)), null);
  const released = fields(stateFile);
  assert.equal(released.hold, undefined);
  assert.equal(released.resolve, undefined);
  assert.equal(released.round_allow, "1");
  assert.equal(await roundCapGate(root, readSlice(root, dir), ports), null, "the extra round may run");
  noteFailedRound(root, readSlice(root, dir), "test");
  assert.equal((await roundCapGate(root, readSlice(root, dir), ports))?.kind, "waiting", "failing it holds the slice again");
});

test("the supervisor may retry a stalls hold once; a second stall or any other hold needs the human", async () => {
  const { root, dir, stateFile } = setup();
  const steers: string[] = [];
  const ports = { steer: async (line: string) => void steers.push(line) };
  const stallOut = async () => {
    await noteRespawn(root, readSlice(root, dir), ports);
    await noteRespawn(root, readSlice(root, dir), ports);
    return noteRespawn(root, readSlice(root, dir), ports);
  };
  assert.equal((await stallOut())?.kind, "waiting");
  writeFrontmatter(stateFile, { resolve: "retry", resolved_by: "supervisor", run: "on" });
  assert.equal(await stuckHoldGate(root, readSlice(root, dir), ports), null, "the first supervisor retry of a stalls hold is allowed");
  assert.equal(fields(stateFile).supervisor_retries, "1");

  assert.equal((await stallOut())?.kind, "waiting", "it stalls again");
  writeFrontmatter(stateFile, { resolve: "retry", resolved_by: "supervisor", run: "on" });
  const refused = await stuckHoldGate(root, readSlice(root, dir), ports);
  assert.equal(refused?.kind, "waiting");
  const after = fields(stateFile);
  assert.equal(after.hold, STUCK_HOLD);
  assert.equal(after.run, "off");
  assert.equal(after.escalated, "refused");
  assert.equal(after.resolve, undefined);
  assert.match(steers.at(-1) ?? "", /supervisor's retry was refused \(it already used its one supervisor retry\)/);

  writeFrontmatter(stateFile, { resolve: "retry", run: "on" });
  assert.equal(await stuckHoldGate(root, readSlice(root, dir), ports), null, "the human may still retry");
});

test("factorySeatBlocked refuses escalated and stuck slices another seat", () => {
  const { root, dir } = setup({ state: "escalated: human\nhold: stuck" });
  const slice = { mission: "m1", id: "s1", state: parseSliceState(fields(join(dir, "state.md"))), spec: "", design: "", proof: "" } as FactorySlice;
  assert.match(factorySeatBlocked(root, slice) ?? "", /escalated to human/);
  writeFrontmatter(join(dir, "state.md"), { escalated: null });
  assert.match(factorySeatBlocked(root, slice) ?? "", /held as stuck/);
});

test("the supervisor may retry a rounds hold once for a targeted fix; needs-human still needs the human", async () => {
  const { root, dir, stateFile } = setup();
  const steers: string[] = [];
  const ports = { steer: async (line: string) => void steers.push(line) };
  for (let i = 0; i < 3; i++) noteFailedRound(root, readSlice(root, dir), "test");
  await roundCapGate(root, readSlice(root, dir), ports);
  writeFrontmatter(stateFile, { resolve: "retry", resolved_by: "supervisor", run: "on" });
  assert.equal(await stuckHoldGate(root, readSlice(root, dir), ports), null, "one supervisor retry at round cap is allowed");
  assert.equal(fields(stateFile).supervisor_retries, "1");

  for (let i = 0; i < 3; i++) noteFailedRound(root, readSlice(root, dir), "test");
  await roundCapGate(root, readSlice(root, dir), ports);
  writeFrontmatter(stateFile, { resolve: "retry", resolved_by: "supervisor", run: "on" });
  assert.equal((await stuckHoldGate(root, readSlice(root, dir), ports))?.kind, "waiting");
  assert.equal(fields(stateFile).escalated, "refused");
  assert.match(steers.at(-1) ?? "", /it already used its one supervisor retry/);

  writeFrontmatter(join(dir, "state.md"), { hold: STUCK_HOLD, stuck_reason: "needs-human", resolve: "retry", resolved_by: "supervisor", run: "on", escalated: null });
  assert.equal((await stuckHoldGate(root, readSlice(root, dir), ports))?.kind, "waiting");
  assert.match(steers.at(-1) ?? "", /a needs-human hold needs the human/);
});

test("the tick leaves a held slice alone, and holds a builder that keeps stopping without progress", async () => {
  const { root, dir, stateFile } = setup({ mission: "round_cap: 3\nrespawn_cap: 2", state: "agent: a0" });
  const known: Record<string, { status: string; attentionReason?: string }> = { a0: { status: "idle", attentionReason: "finished" } };
  const created: string[] = [];
  const said: string[] = [];
  const paseo: TickPaseo = {
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    steer: async (line) => void said.push(line),
    agents: {
      ref: (id) => ({ refresh: async () => (known[id] ? { agent: known[id] } : null) }),
      create: async () => {
        const id = `new-${created.length + 1}`;
        created.push(id);
        // Each fresh builder ends its turn with nothing done.
        known[id] = { status: "idle", attentionReason: "finished" };
        return { id };
      },
    },
  };
  await runFactoryTick(root, paseo);
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 2, "two restarts are allowed");
  const third = await runFactoryTick(root, paseo);
  assert.equal(created.length, 2, "the third restart does not start");
  assert.equal(third.kind, "waiting");
  assert.equal(fields(stateFile).hold, STUCK_HOLD);
  assert.equal(fields(stateFile).stuck_reason, "stalls");
  assert.ok(existsSync(join(dir, "stuck.md")));
  assert.equal(said.filter((line) => line.includes("is stuck")).length, 1);

  // The manager turns it back on: the tick still starts nothing.
  writeFrontmatter(stateFile, { run: "on" });
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 2);
});

test("a failure's fingerprint ignores order, bullets, checkboxes and run-specific ids", () => {
  const a = failureSignature("- [ ] chord inspect ev_3b7ddbe5dbbd911d omits row text\n- [ ] stability file contradicts its compare");
  const b = failureSignature("- stability file contradicts its compare\n* [ ] chord inspect ev_a5a19a7e94174720 omits row text");
  assert.equal(a, b);
  assert.notEqual(a, failureSignature("- [ ] chord inspect omits panel visibility"));
  assert.equal(failureSignature("  \n\n"), "");
});

test("openFindings lists only the unchecked review findings", () => {
  const state = "# S\r\n\r\n## Review findings\r\n- [x] fixed thing\r\n- [ ] still broken\r\n- [ ] also broken\r\n\r\n## Status\r\nreview-failed\r\n";
  assert.equal(openFindings(state), "- [ ] still broken\n- [ ] also broken");
});

test("hasBlockingFinding ignores findings tagged non-blocking; untagged ones block", () => {
  assert.equal(hasBlockingFinding("- [ ] non-blocking: rename a field\n- [ ] Non-blocking: add a script"), false);
  assert.equal(hasBlockingFinding("- [ ] non-blocking: rename\n- [ ] blocking: wrong value"), true);
  assert.equal(hasBlockingFinding("- [ ] still broken"), true);
  assert.equal(hasBlockingFinding(""), false);
});

test("a scout review whose open findings are all non-blocking is not a failed round", () => {
  const { root, dir, stateFile } = setup({ kind: "scout" });
  const review = "# S\n\n## Review findings\n- [x] blocking: fixed thing\n- [ ] non-blocking: rename the metric\n- [ ] non-blocking: wire the test\n";
  noteFailedRound(root, readSlice(root, dir), "review", openFindings(review));
  noteFailedRound(root, readSlice(root, dir), "review", openFindings(review));
  assert.equal(fields(stateFile).scout_review_fails, undefined);
  assert.equal(fields(stateFile).failed_rounds, undefined);
  noteFailedRound(root, readSlice(root, dir), "review", "- [ ] blocking: pack contradicts the contract");
  assert.equal(fields(stateFile).scout_review_fails, "1");
  assert.equal(fields(stateFile).failed_rounds, "1");
});

test("a round that fails the same way as the one before stops at round 2 as no-progress", async () => {
  const { root, dir, stateFile } = setup();
  const { said, ports } = lines();
  noteFailedRound(root, readSlice(root, dir), "test", "login submit returns 500");
  assert.equal(await roundCapGate(root, readSlice(root, dir), ports), null);
  noteFailedRound(root, readSlice(root, dir), "test", "login submit returns 500");
  const result = await roundCapGate(root, readSlice(root, dir), ports);
  assert.deepEqual(result, { kind: "waiting", slice: "s1", why: "it is stuck (no-progress)" });
  assert.equal(fields(stateFile).stuck_reason, "no-progress");
  assert.match(readFileSync(join(dir, "stuck.md"), "utf8"), /round 2 failed the same way as the round before/);
  assert.equal(said.length, 1);
});

test("rounds that fail differently keep their third try; a repeated block reason is no progress", async () => {
  const changing = setup();
  const { ports } = lines();
  noteFailedRound(changing.root, readSlice(changing.root, changing.dir), "review", "- [ ] spec gap A\n- [ ] spec gap B");
  noteFailedRound(changing.root, readSlice(changing.root, changing.dir), "review", "- [ ] spec gap B");
  assert.equal(await roundCapGate(changing.root, readSlice(changing.root, changing.dir), ports), null, "fewer findings is progress");

  const blocked = setup();
  noteFailedRound(blocked.root, readSlice(blocked.root, blocked.dir), "block", "its builder stopped with no `build-done` in proof.md.");
  noteFailedRound(blocked.root, readSlice(blocked.root, blocked.dir), "block", "its builder stopped with no `build-done` in proof.md.");
  assert.equal((await roundCapGate(blocked.root, readSlice(blocked.root, blocked.dir), ports))?.kind, "waiting");
  assert.equal(fields(blocked.stateFile).stuck_reason, "no-progress");
});

test("a capture: human slice is held for the human before any seat starts; the human's retry lets agents go on", async () => {
  const { root, dir, stateFile } = setup({ kind: "scout", state: "capture: human" });
  const created: string[] = [];
  const said: string[] = [];
  const paseo: TickPaseo = {
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    steer: async (line) => void said.push(line),
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async () => {
        created.push(`new-${created.length + 1}`);
        return { id: created.at(-1)! };
      },
    },
  };
  const first = await runFactoryTick(root, paseo);
  assert.equal(first.kind, "waiting");
  assert.equal(created.length, 0, "no agent round is spent");
  const held = fields(stateFile);
  assert.equal(held.hold, STUCK_HOLD);
  assert.equal(held.stuck_reason, "human-capture");
  assert.match(readFileSync(join(dir, "stuck.md"), "utf8"), /Perform it while the capture runs/);

  // The supervisor may not stand in for the human here.
  writeFrontmatter(stateFile, { resolve: "retry", resolved_by: "supervisor", run: "on" });
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 0);
  assert.equal(fields(stateFile).escalated, "refused");

  writeFrontmatter(stateFile, { resolve: "retry", run: "on" });
  await runFactoryTick(root, paseo);
  assert.equal(fields(stateFile).capture, "done");
  assert.equal(fields(stateFile).hold, undefined);
  assert.equal(created.length, 1, "agent rounds go on from the capture");
});

test("a reworded repeat is no progress; fewer failing items always counts as progress", () => {
  const before = failureLines("- [ ] sticky header does not stay pinned after scrolling 400px\n- [ ] sticky offset ignores admin bar height");
  const reworded = failureLines("- [ ] the sticky header doesn't stay pinned after scrolling 400px\n- [ ] sticky offset still ignores the admin bar height");
  assert.equal(sameFailure(before, reworded), true);
  assert.equal(sameFailure(before, failureLines("- [ ] sticky header does not stay pinned after scrolling 400px")), false, "one item fixed is progress");
  assert.equal(sameFailure(before, failureLines("- [ ] group position resets on save\n- [ ] undo restores wrong parent")), false);
  assert.equal(sameFailure([], reworded), false);
});

test("a reworded repeat stops the slice at round 2", async () => {
  const { root, dir, stateFile } = setup();
  const { ports } = lines();
  noteFailedRound(root, readSlice(root, dir), "review", "- [ ] sticky header does not stay pinned after scrolling");
  noteFailedRound(root, readSlice(root, dir), "review", "- [ ] the sticky header still doesn't stay pinned after scrolling");
  assert.equal((await roundCapGate(root, readSlice(root, dir), ports))?.kind, "waiting");
  assert.equal(fields(stateFile).stuck_reason, "no-progress");
});

test("a scout whose spec describes human-only behavior is held up front; capture: agent overrides", () => {
  const scout = setup({ kind: "scout" });
  const spec = (root: string, dir: string, text: string) => ({ ...readSlice(root, dir), spec: text });
  assert.match(humanOnlyReason(scout.root, spec(scout.root, scout.dir, "Capture Bricks behavior on hover over a structure row.")) ?? "", /"hover"/);
  assert.match(humanOnlyReason(scout.root, spec(scout.root, scout.dir, "Record the Ctrl+Shift+D keyboard shortcut.")) ?? "", /Ctrl\+|keyboard shortcut/i);
  assert.equal(humanOnlyReason(scout.root, spec(scout.root, scout.dir, "Measure the group position geometry.")), null);
  writeFrontmatter(scout.stateFile, { capture: "agent" });
  assert.equal(humanOnlyReason(scout.root, spec(scout.root, scout.dir, "Capture behavior on hover.")), null);

  const ship = setup({ kind: "ship" });
  assert.equal(humanOnlyReason(ship.root, spec(ship.root, ship.dir, "Capture behavior on hover.")), null, "only scouts are matched by spec");
  const uncapped = setup({ kind: "scout", mission: "round_cap: off" });
  assert.equal(humanOnlyReason(uncapped.root, spec(uncapped.root, uncapped.dir, "Capture behavior on hover.")), null, "only in capped missions");
});

function stuckShip() {
  const made = setup({ kind: "ship" });
  for (let i = 0; i < 3; i++) noteFailedRound(made.root, readSlice(made.root, made.dir), "test", `check ${i} failed`);
  return made;
}

test("ship-proven releases a stuck ship slice for one last round, once, with its follow-up linked", async () => {
  const { root, dir, stateFile } = stuckShip();
  const { said, ports } = lines();
  await roundCapGate(root, readSlice(root, dir), ports);
  assert.match(said[0], /Default: ship the proven part/);
  put(join(sliceDir(root, "m1", "s1-e2e"), "state.md"), "---\nphase: spec\nrun: off\nkind: ship\n---\n");
  writeFrontmatter(stateFile, { resolve: "ship-proven", follow_up: "s1-e2e", run: "on" });
  assert.equal(await stuckHoldGate(root, readSlice(root, dir), ports), null);
  const after = fields(stateFile);
  assert.equal(after.hold, undefined);
  assert.equal(after.ship_proven, "on");
  assert.equal(frontmatter(readFileSync(join(sliceDir(root, "m1", "s1-e2e"), "state.md"), "utf8")).follow_up_of, "s1");
  assert.equal(await roundCapGate(root, readSlice(root, dir), ports), null, "one more round may run");

  const builder = shipProvenLines(readFileSync(stateFile, "utf8"), "builder").join("\n");
  assert.match(builder, /TODO\(s1-e2e\)/);
  assert.match(builder, /passes on the base branch and now fails is a regression/);
  assert.match(shipProvenLines(readFileSync(stateFile, "utf8"), "qa").join("\n"), /full browser \(e2e\) suite/);
  assert.match(shipProvenLines(readFileSync(stateFile, "utf8"), "reviewer").join("\n"), /must not close the ticket/);

  noteFailedRound(root, readSlice(root, dir), "test", "something else broke");
  await roundCapGate(root, readSlice(root, dir), ports);
  writeFrontmatter(stateFile, { resolve: "ship-proven", follow_up: "s1-e2e", run: "on" });
  assert.equal((await stuckHoldGate(root, readSlice(root, dir), ports))?.kind, "waiting", "only once per slice");
  assert.equal(fields(stateFile).escalated, "refused");
});

test("ship-proven is refused without an existing follow-up, on a scout, on a follow-up, and for other holds", async () => {
  const { ports } = lines();
  const noFollowUp = stuckShip();
  await roundCapGate(noFollowUp.root, readSlice(noFollowUp.root, noFollowUp.dir), ports);
  writeFrontmatter(noFollowUp.stateFile, { resolve: "ship-proven", follow_up: "missing-slice", run: "on" });
  assert.equal((await stuckHoldGate(noFollowUp.root, readSlice(noFollowUp.root, noFollowUp.dir), ports))?.kind, "waiting");
  assert.equal(shipProvenRefusal(noFollowUp.root, readSlice(noFollowUp.root, noFollowUp.dir), { stuck_reason: "rounds", follow_up: "missing-slice" }), "the follow-up slice missing-slice does not exist yet");

  const scout = setup({ kind: "scout" });
  assert.match(shipProvenRefusal(scout.root, readSlice(scout.root, scout.dir), { stuck_reason: "rounds", follow_up: "x" }) ?? "", /only a ship slice/);
  const ship = setup({ kind: "ship" });
  assert.match(shipProvenRefusal(ship.root, readSlice(ship.root, ship.dir), { stuck_reason: "rounds", follow_up: "x", follow_up_of: "parent" }) ?? "", /itself the follow-up of parent/);
  assert.match(shipProvenRefusal(ship.root, readSlice(ship.root, ship.dir), { stuck_reason: "stalls", follow_up: "x" }) ?? "", /stalls hold is not one to ship from/);
});

describe("checkLines", () => {
  const subject = "Count a local commit as progress in the stall detector";
  const a = "- e2e/a.spec.ts times out base: fail";
  const b = "- e2e/b.spec.ts times out base: fail";

  test("drops a commit subject written before the checks (the real OG-S24 order)", () => {
    // Arrange: marker, subject, then the two checks with no blank line
    const status = `test-failed\n${subject}\n${a}\n${b}\n`;
    // Act
    const lines = checkLines(status);
    // Assert: only the checks remain, and they all fail on base
    assert.equal(lines, `${a}\n${b}`);
    assert.equal(failsOnBase(lines), true);
  });

  test("one check passing on base is not a base failure", () => {
    // Arrange + Act
    const lines = checkLines(`test-failed\n${subject}\n${a}\n- e2e/b.spec.ts fails base: pass\n`);
    // Assert
    assert.equal(failsOnBase(lines), false);
  });

  test("drops a commit subject written after the checks", () => {
    assert.equal(checkLines(`test-failed\n${a}\n${b}\n${subject}\n`), `${a}\n${b}`);
  });

  test("keeps a path-first line with no bullet", () => {
    assert.equal(checkLines(`test-failed\n\ne2e/c.spec.ts fails base: fail\n`), "e2e/c.spec.ts fails base: fail");
  });

  test("keeps an unbulleted command line, with its colon, that names a failing check", () => {
    // Arrange: a runner word and a backticked command, neither bulleted nor carrying `base:`
    const npm = "npm run typecheck: TS2322 in a.ts";
    const ticked = "`node check.js`: exit 1";
    // Act + Assert
    assert.equal(checkLines(`test-failed\n${subject}\n${npm}\n${ticked}\n`), `${npm}\n${ticked}`);
  });

  test("a prose line after the checks have started ends the list", () => {
    assert.equal(checkLines(`test-failed\n${a}\n\nSee the proof for detail.\n${b}\n`), a);
  });

  test("a prose-only status has no check lines and is no base failure", () => {
    assert.equal(checkLines(`test-failed\nThe QA seat could not run.\n`), "");
    assert.equal(failsOnBase(""), false);
  });

  test("for any checks followed by prose, the result is exactly the checks", () => {
    // Arrange: a few check shapes and a few prose tails, in every pairing
    const checks = [a, "npx tsc --noEmit: exit 2", "src/x.ts:3 bad", "* e2e/d.spec.ts base: pass"];
    const tails = [subject, "Fix the parser.", "Done."];
    for (const tail of tails) {
      for (let n = 1; n <= checks.length; n++) {
        const want = checks.slice(0, n).join("\n");
        // Act + Assert
        assert.equal(checkLines(`test-failed\n${want}\n${tail}\n`), want, `${n} checks then "${tail}"`);
      }
    }
  });
});
