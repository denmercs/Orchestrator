import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { readMarker } from "../shared/story-method";
import type { LoopHost } from "../shared/loop-host";
import { fakeLoopHost, type FakeAgent } from "../test-support/fake-loop-host";
import { frontmatter, writeFrontmatter } from "./harness-layout";

// The step-output checks: a bad `## Plan` or `## Cycles` gets a nudge, and blocks as bad-output past the cap.
// A home folder of this run's own, so the loop's registry never touches the real one.
const home = mkdtempSync(join(tmpdir(), "loop-step-output-home-"));
process.env.HOME = home;
const { createInitiativeLoop: createLoop, initiativeLoopsFile } = await import("./initiative-loop");
const registry = initiativeLoopsFile(home);
const createInitiativeLoop = (...args: Parameters<typeof createLoop>) => {
  const withRegistry: Parameters<typeof createLoop> = [...args];
  withRegistry[9] ??= registry;
  return createLoop(...withRegistry);
};

type Agent = FakeAgent;

// A repo with one initiative (loop on), one phase and one story mid-Implement in a worktree.
function fixture(agent = "a1", packageName = "@denmercs/orchestrator") {
  const root = mkdtempSync(join(tmpdir(), "loop-repo-"));
  const worktree = join(root, "wt");
  const init = join(root, ".harness", "initiatives", "demo");
  const phase = join(init, "phases", "1-meter");
  mkdirSync(join(phase, "stories"), { recursive: true });
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  // The loop commits each finished step in the worktree, so it has to be a repo.
  execFileSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: packageName }));
  writeFileSync(join(init, "initiative.md"), "---\nloop: on\n---\n# Initiative: Demo\n", "utf8");
  writeFileSync(join(phase, "phase.md"), "---\nphase: 1\ntitle: Meter\n---\n", "utf8");
  const story = join(phase, "stories", "01-story.md");
  writeFileSync(
    story,
    `---\nid: S1\ntitle: Demo story\nstatus: implementing\nstep: implement\nround: 1\nbranch: feature/s1\nbase: origin/main\nworkspace: ws1\nworktree: ${worktree}\nagent: ${agent}\n---\n\n## Goal\n\nShip it.\n`,
    "utf8",
  );
  writeFileSync(join(worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nimplement-running\n", "utf8");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify([root]), "utf8");
  const labels = {
    kind: "initiative-loop",
    "loop-repo": root,
    "loop-initiative": "demo",
    "loop-phase": "1-meter",
    "loop-story": "S1",
    "loop-step": "implement",
    "loop-round": "1",
  };
  return { root, worktree, story, labels };
}

// A fake LoopHost: `api` is an alias of `host` so tests can pass either name into the loop.
function fakePaseo(live: Agent[], usage?: { providers: unknown[] | null }) {
  const bag = fakeLoopHost(live, usage);
  const host: LoopHost = {
    ...bag.host,
    refreshSession: async (id) => {
      const found = await bag.host.refreshSession(id);
      return found ? { ...found, status: found.status ?? "idle" } : found;
    },
  };
  return { host, api: host, created: bag.created, sent: bag.sent, archived: bag.archived, live: bag.live };
}

const noExtras = async () => ({ phases: DEFAULT_PHASES, sources: [] });
const loop = () =>
  createInitiativeLoop(async () => DEFAULT_LOOP_CONFIG, async () => FALLBACK_AGENT_CONFIG, noExtras);
const storyMeta = (file: string) => frontmatter(readFileSync(file, "utf8"));

// Fakes the turn end of the story's plan agent a1, with Implement cycle 1 next.
function planDone() {
  const fx = fixture("a1");
  writeFrontmatter(fx.story, { status: "planning", step: "plan" });
  const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-step": "plan" } }]);
  writeFileSync(
    join(fx.worktree, ".harness", "state.md"),
    "# S1 — Demo story\n\n## Status\nplan-done\n\n## Plan\nChange `server/meter.ts`.\n\n**Files:**\n- `server/meter.ts`\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n",
    "utf8",
  );
  const turnEnded = (id: string) =>
    ({ agentId: id, outcome: { kind: "completed" } }) as unknown as Parameters<ReturnType<typeof loop>["onTurnEnded"]>[1];
  return { ...fx, api, created, sent, turnEnded };
}

test("a plan-done turn with no ## Plan nudges the same agent and starts nothing; the third bad turn blocks bad-output", async () => {
  const fx = planDone();
  const initiative = loop();
  const badTurn = async () => {
    writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-done\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n", "utf8");
    await initiative.onTurnEnded(fx.api, fx.turnEnded("a1"));
  };

  await badTurn();

  assert.equal(fx.created.length, 0);
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].id, "a1");
  assert.match(fx.sent[0].text, /`## Plan` is missing or empty/);
  assert.equal(readMarker(readFileSync(join(fx.worktree, ".harness", "state.md"), "utf8")).marker, "plan-running");
  assert.equal(storyMeta(fx.story).cause_tally, "bad-output:1");
  assert.equal(storyMeta(fx.story).stalled, undefined);

  await badTurn();
  assert.equal(fx.sent.length, 2);
  assert.equal(storyMeta(fx.story).cause_tally, "bad-output:2");

  await badTurn();
  assert.equal(fx.sent.length, 2);
  assert.equal(fx.created.length, 0);
  assert.equal(storyMeta(fx.story).status, "blocked");
  assert.equal(storyMeta(fx.story).block_cause, "bad-output");
});

test("a bad plan-done whose nudge can't be sent leaves the step stalled for the tick, not silently running", async () => {
  const fx = planDone();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-done\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n", "utf8");
  const failing: LoopHost = { ...fx.api, sendToStep: async () => { throw new Error("daemon gone"); } };

  await loop().onTurnEnded(failing, fx.turnEnded("a1"));

  const meta = storyMeta(fx.story);
  assert.equal(meta.cause_tally, "bad-output:1");
  assert.equal(meta.stalled, "It ended its turn without writing the step's marker.");
  assert.equal(fx.created.length, 0);
});

test("the tick nudges an idle agent whose plan-done is malformed and starts no Implement", async () => {
  const fx = planDone();
  writeFileSync(join(fx.worktree, ".harness", "state.md"), "# S1 — Demo story\n\n## Status\nplan-done\n\n## Cycles\n- [ ] Cycle 1 — Reads: test → change\n", "utf8");
  const initiative = loop();
  // Any turn end hands the loop its host; this one belongs to no story.
  await initiative.onTurnEnded(fx.api, fx.turnEnded("nobody"));

  await initiative.tick();

  assert.equal(fx.created.length, 0);
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].id, "a1");
  assert.match(fx.sent[0].text, /`## Plan` is missing or empty/);
  assert.equal(storyMeta(fx.story).cause_tally, "bad-output:1");
});

test("the parent's implement-done commits once and starts Review; with a cycle unticked the story blocks", async () => {
  const finish = (cycles: string) => {
    const fx = fixture("a1");
    writeFrontmatter(fx.story, { cycles: "subagents" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: fx.worktree, encoding: "utf8" }).trim();
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(fx.worktree, "meter.ts"), "export const meter = 1;\n", "utf8");
    writeFileSync(
      join(fx.worktree, ".harness", "state.md"),
      `# S1 — Demo story\n\n## Status\nimplement-done\n\n## Cycles\n${cycles}`,
      "utf8",
    );
    const { api, created, sent } = fakePaseo([{ id: "a1", labels: { ...fx.labels, "loop-cycles": "subagents" } }]);
    const turnEnded = { agentId: "a1", outcome: { kind: "completed" } } as unknown as Parameters<
      ReturnType<typeof loop>["onTurnEnded"]
    >[1];
    return { ...fx, api, created, sent, turnEnded, git };
  };

  const done = finish("- [x] Cycle 1 — Reads: test → change\n- [x] Cycle 2 — Warns: warning test → warn once\n");
  await loop().onTurnEnded(done.api, done.turnEnded);

  assert.equal(done.git("log", "--format=%s"), "Demo story");
  assert.deepEqual(
    done.created.map((agent) => [agent.labels["loop-step"], agent.labels["loop-round"]]),
    [["review", "1"]],
  );

  const open = finish("- [x] Cycle 1 — Reads: test → change\n- [ ] Cycle 2 — Warns: warning test → warn once\n");
  const state = join(open.worktree, ".harness", "state.md");
  const unticked = readFileSync(state, "utf8");
  await loop().onTurnEnded(open.api, open.turnEnded);

  // The first bad turn is a nudge to the same agent, not a block.
  assert.equal(open.created.length, 0);
  assert.equal(open.sent.length, 1);
  assert.match(open.sent[0].text, /Cycle 2/);
  assert.equal(storyMeta(open.story).cause_tally, "bad-output:1");

  // The second bad turn nudges again; the third is past the cap.
  writeFileSync(state, unticked, "utf8");
  await loop().onTurnEnded(open.api, open.turnEnded);
  assert.equal(open.sent.length, 2);
  writeFileSync(state, unticked, "utf8");
  await loop().onTurnEnded(open.api, open.turnEnded);
  assert.equal(open.sent.length, 2);

  assert.equal(open.created.length, 0);
  assert.equal(storyMeta(open.story).status, "blocked");
  assert.equal(storyMeta(open.story).block_cause, "bad-output");
  assert.equal(storyMeta(open.story).block_kind, "step");
  assert.match(storyMeta(open.story).blocked_reason ?? "", /Cycle 2/);
});
