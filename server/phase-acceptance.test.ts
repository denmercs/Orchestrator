import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { activePhase } from "./initiative-loop/registry";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { fakeLoopHost } from "../test-support/fake-loop-host";
import { activityFile, readActivity } from "./activity-log";
import { createContext } from "./initiative-loop/context";
import { acceptancePrompt, finishAcceptance, gatherAcceptanceInputs, markAcceptanceDue, nextStoryFile, parseAcceptance, phaseAccepted, runAcceptance } from "./phase-acceptance";
import { KIND, phaseMeta } from "./initiative-loop/common";
import { readStoryFiles, writeFrontmatter } from "./harness-layout";
import { readSection } from "../shared/story-method";
import { advance } from "./initiative-loop/steps";
import { turnEndMethods } from "./initiative-loop/turn-end";
import type { LoopTurnEnded } from "../shared/loop-host";

const roots: string[] = [];
after(() => roots.forEach((root) => { rmSync(root, { recursive: true, force: true }); }));

// One initiative with one phase; `acceptance` undefined leaves the field out.
function setup(statuses: string[], acceptance?: string) {
  const dir = mkdtempSync(join(tmpdir(), "phase-acceptance-"));
  roots.push(dir);
  const phaseDir = join(dir, "phases", "1-p");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(dir, "initiative.md"), "---\ntitle: T\n---\n");
  writeFileSync(join(phaseDir, "phase.md"), `---\nphase: 1\n${acceptance ? `acceptance: ${acceptance}\nacceptance_agent: a1\n` : ""}---\n`);
  statuses.forEach((status, i) => { writeFileSync(join(phaseDir, "stories", `0${i + 1}-s.md`), `---\nid: S${i + 1}\nstatus: ${status}\n---\n`); });
  return { phaseDir, init: { root: dir, slug: "t", dir } };
}

for (const acceptance of ["pending", "running", "gaps", "failed"]) {
  test(`a fully merged phase with acceptance ${acceptance} is not done`, () => {
    const { phaseDir, init } = setup(["merged", "merged"], acceptance);
    assert.equal(phaseAccepted(phaseDir), false);
    assert.equal(activePhase(init).done, false);
    assert.equal(activePhase(init).phaseDir, phaseDir);
  });
}

for (const acceptance of ["pass", undefined]) {
  test(`a fully merged phase with acceptance ${acceptance ?? "absent"} is done`, () => {
    const { phaseDir, init } = setup(["merged", "merged"], acceptance);
    assert.equal(phaseAccepted(phaseDir), true);
    assert.deepEqual([activePhase(init).done, activePhase(init).phaseDir], [true, null]);
  });
}

test("a phase with an unmerged story is not accepted even when acceptance is pass", () => {
  const { phaseDir } = setup(["merged", "todo"], "pass");
  assert.equal(phaseAccepted(phaseDir), false);
});

// Gives S2 a merge time, the way recordMerged does before it marks the phase due.
function mergeLast(phaseDir: string, mergedAt = "2026-01-02T03:04:05Z") {
  const story = readStoryFiles(phaseDir).find((item) => item.id === "S2")!;
  writeFrontmatter(story.path, { merged_at: mergedAt });
  return story;
}

test("the merge that completes a phase marks acceptance pending with that merge's key", () => {
  const { phaseDir } = setup(["merged", "merged"]);
  const story = mergeLast(phaseDir);
  markAcceptanceDue(phaseDir, story);
  const meta = phaseMeta(phaseDir);
  assert.equal(meta.acceptance, "pending");
  assert.equal(meta.acceptance_for, "S2@2026-01-02T03:04:05Z");
  assert.equal(phaseAccepted(phaseDir), false);
});

test("a merge that leaves a story unmerged does not mark acceptance", () => {
  const { phaseDir } = setup(["merged", "todo"]);
  const story = readStoryFiles(phaseDir)[0];
  writeFrontmatter(story.path, { merged_at: "2026-01-02T03:04:05Z" });
  markAcceptanceDue(phaseDir, story);
  assert.equal(phaseMeta(phaseDir).acceptance, undefined);
  assert.equal(phaseMeta(phaseDir).acceptance_for, undefined);
});

test("the same merge key does not reset a check that already ran", () => {
  const { phaseDir } = setup(["merged", "merged"]);
  const story = mergeLast(phaseDir);
  markAcceptanceDue(phaseDir, story);
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance: "gaps" });
  markAcceptanceDue(phaseDir, story);
  assert.equal(phaseMeta(phaseDir).acceptance, "gaps");
  // A later merge has a new key, so the phase is due again.
  markAcceptanceDue(phaseDir, mergeLast(phaseDir, "2026-02-02T00:00:00Z"));
  assert.equal(phaseMeta(phaseDir).acceptance, "pending");
  assert.equal(phaseMeta(phaseDir).acceptance_for, "S2@2026-02-02T00:00:00Z");
});

test("the acceptance prompt carries the phase, architecture, outcomes and PR file lists, and states the reply format", async () => {
  const { phaseDir, init } = setup(["merged", "merged"]);
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\n---\nGoal: ship the thing.\n\n## Gaps this phase closes\n- AGG-1\n\n## Acceptance\nOLD VERDICT TEXT\n");
  writeFileSync(join(phaseDir, "architecture.md"), "Architecture: one module.\n");
  const [first, second] = readStoryFiles(phaseDir);
  writeFileSync(first.path, "---\nid: S1\ntitle: First story\nstatus: merged\npr: 11\n---\nBody\n\n## Outcome\nFirst outcome text.\n");
  writeFileSync(second.path, "---\nid: S2\ntitle: Second story\nstatus: merged\npr: 12\n---\nBody\n\n## Outcome\nSecond outcome text.\n");
  const calls: string[][] = [];
  // A fake gh: PR 11 lists files, PR 12 fails.
  const fakeGh = async (args: string[]) => {
    calls.push(args);
    if (args.includes("12")) throw new Error("boom");
    return "server/a.ts\nserver/b.ts\n";
  };
  const prompt = acceptancePrompt(await gatherAcceptanceInputs(init, phaseDir, fakeGh));
  assert.deepEqual(calls[0].slice(0, 4), ["pr", "diff", "11", "--name-only"]);
  for (const text of ["Goal: ship the thing.", "AGG-1", "Architecture: one module.", "S1", "First story", "First outcome text.", "S2", "Second story", "Second outcome text.", "server/a.ts", "server/b.ts", "file list unavailable"]) {
    assert.ok(prompt.includes(text), `missing ${text}`);
  }
  assert.ok(!prompt.includes("OLD VERDICT TEXT"));
  for (const text of ["Result: pass", "Result: gaps", "- Gap: <title> — <what is missing>", "Gaps this phase closes"]) assert.ok(prompt.includes(text), `missing ${text}`);
});

// A loop context over a fake host, for the cycle that starts the acceptance agent.
function started(statuses: string[], acceptance: string, extra = "", live: { id: string; labels: Record<string, string> }[] = []) {
  const { phaseDir, init } = setup(statuses, acceptance);
  if (extra) writeFrontmatter(join(phaseDir, "phase.md"), Object.fromEntries(extra.split(",").map((pair) => pair.split("=") as [string, string])));
  const fake = fakeLoopHost(live);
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

test("pending acceptance starts one read-only review agent in the repo-root workspace and records it", async () => {
  // Arrange
  const { run, created, adopted, archived, phaseDir, init } = started(["merged", "merged"], "pending");

  // Act
  const reason = await run();

  // Assert: one agent in a workspace registered for the repo root, never archived, labelled without a story
  assert.match(reason, /checking Phase 1 against its goal/);
  assert.equal(created.length, 1);
  assert.deepEqual(adopted.map((item) => item.directory), [init.root]);
  assert.equal(created[0].workspace, "ws1");
  assert.deepEqual(archived, []);
  assert.equal(created[0].labels.kind, KIND);
  assert.equal(created[0].labels["loop-step"], "acceptance");
  assert.equal(created[0].labels["loop-phase"], "1-p");
  assert.equal("loop-story" in created[0].labels, false);
  assert.ok(["default", "ask"].includes(created[0].config?.modeId ?? ""));
  assert.match(created[0].prompt ?? "", /Result: pass/);
  const meta = phaseMeta(phaseDir);
  assert.equal(meta.acceptance, "running");
  assert.equal(meta.acceptance_agent, "n1");
  assert.ok(!Number.isNaN(Date.parse(meta.acceptance_at)));
});

test("an existing workspace for the repo root is reused, not registered again", async () => {
  // Arrange: the host already lists a workspace for the root
  const { run, created, adopted, host, init } = started(["merged", "merged"], "pending");
  await host.adoptStoryWorkspace({ title: "root", directory: init.root });

  // Act
  await run();

  // Assert
  assert.equal(adopted.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].workspace, "ws1");
});

test("running acceptance whose session is confirmed gone is failed", async () => {
  // Arrange: the recorded agent is not in the host's agent list
  const { run, created, phaseDir } = started(["merged", "merged"], "running", "acceptance_agent=gone1");

  // Act
  const reason = await run();

  // Assert
  assert.equal(phaseMeta(phaseDir).acceptance, "failed");
  assert.match(reason, /Phase 1 acceptance failed: /);
  assert.equal(created.length, 0);
});

test("running acceptance with a live agent never starts a second one", async () => {
  // Arrange
  const { run, created, phaseDir } = started(["merged", "merged"], "running", "acceptance_agent=a1", [{ id: "a1", labels: {} }]);

  // Act
  await run();
  await run();

  // Assert: still running, and nothing new started
  assert.equal(phaseMeta(phaseDir).acceptance, "running");
  assert.equal(created.length, 0);
});

// parseAcceptance reads the agent's verdict; anything it can't trust is invalid.
test("parseAcceptance reads a pass, tolerating markdown and surrounding text", () => {
  assert.deepEqual(parseAcceptance("Checked the repo.\n\n**Result: pass**\nAll good."), { kind: "pass" });
  assert.deepEqual(parseAcceptance("Result: PASS"), { kind: "pass" });
});

test("parseAcceptance reads gaps with a title and detail per line, for each separator", () => {
  const text = [
    "Result: gaps",
    "- Gap: Missing export — the CSV export is not wired up",
    "- Gap: No docs - the README is not updated",
    "* **Gap:** Slow index: it rebuilds on every read",
    "Thanks.",
  ].join("\n");
  assert.deepEqual(parseAcceptance(text), {
    kind: "gaps",
    gaps: [
      { title: "Missing export", detail: "the CSV export is not wired up" },
      { title: "No docs", detail: "the README is not updated" },
      { title: "Slow index", detail: "it rebuilds on every read" },
    ],
  });
});

test("parseAcceptance uses the last Result line when there are several", () => {
  assert.deepEqual(parseAcceptance("Result: gaps\n- Gap: A — b\n\nOn reflection:\nResult: pass"), { kind: "pass" });
  assert.equal(parseAcceptance("Result: pass\n\nActually:\nResult: gaps\n- Gap: A — b").kind, "gaps");
});

test("parseAcceptance is invalid with no Result line, or gaps with no gap lines", () => {
  assert.equal(parseAcceptance("Looks fine to me.").kind, "invalid");
  assert.equal(parseAcceptance("").kind, "invalid");
  assert.equal(parseAcceptance("Result: gaps\nnothing listed").kind, "invalid");
  assert.equal(parseAcceptance("Result: maybe").kind, "invalid");
});

// finishAcceptance reads the agent's turn-end and files the verdict.
const reply = (text: string, outcome: { kind: "completed" } | { kind: "failed"; message: string } | { kind: "canceled" } = { kind: "completed" }) => ({
  agentId: "a1",
  outcome,
  timeline: [{ type: "user_message", text: "check" }, { type: "assistant_message", text }],
});
const indexOf = (init: { dir: string }) => readFileSync(join(init.dir, "initiative.md"), "utf8");
const phaseText = (phaseDir: string) => readFileSync(join(phaseDir, "phase.md"), "utf8");

test("a pass writes Passed <date> under Acceptance, sets pass, and the index shows the phase accepted", async () => {
  // Arrange: a running check with an old verdict already in phase.md
  const { phaseDir, init } = setup(["merged", "merged"], "running");
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\nacceptance: running\nacceptance_agent: a1\n---\nGoal.\n\n## Acceptance\n\nold failure\n");

  // Act
  await finishAcceptance(init, phaseDir, reply("Looked at it.\nResult: pass"), undefined, summaryDeps());

  // Assert: replaced, not duplicated
  assert.equal(phaseMeta(phaseDir).acceptance, "pass");
  const text = phaseText(phaseDir);
  assert.match(readSection(text, "Acceptance"), /Passed \d{4}-\d{2}-\d{2}/);
  assert.ok(!text.includes("old failure"));
  assert.equal(text.match(/## Acceptance/g)?.length, 1);
  assert.match(indexOf(init), /pass/);
});

test("gaps are listed under Acceptance and filed as todo stories with the next number and id, no hold, at most 5", async () => {
  // Arrange: two merged stories, 01 and 02
  const { phaseDir, init } = setup(["merged", "merged"], "running");
  const text = ["Result: gaps", ...[1, 2, 3, 4, 5, 6, 7].map((n) => `- Gap: Missing part ${n} — detail ${n}`)].join("\n");

  // Act
  await finishAcceptance(init, phaseDir, reply(text));

  // Assert
  assert.equal(phaseMeta(phaseDir).acceptance, "gaps");
  assert.match(readSection(phaseText(phaseDir), "Acceptance"), /Missing part 1/);
  const filed = readStoryFiles(phaseDir).filter((s) => s.meta.discovered_from === "acceptance");
  assert.equal(filed.length, 5);
  assert.deepEqual(filed.map((s) => s.id), ["S3", "S4", "S5", "S6", "S7"]);
  assert.ok(filed[0].path.endsWith(join("stories", "03-missing-part-1.md")));
  assert.equal(filed[0].meta.status, "todo");
  assert.equal(filed[0].meta.title, "Missing part 1");
  assert.equal("hold" in filed[0].meta, false);
  assert.match(readFileSync(filed[0].path, "utf8"), /detail 1/);
  assert.equal(phaseAccepted(phaseDir), false);
});

test("nextStoryFile gives the next NN and the next id in the phase's style, counting every phase of the initiative", () => {
  // Arrange: S1 and S2 here, and an S9 in another phase that the new id must clear
  const { phaseDir, init } = setup(["merged", "todo"]);
  const other = join(init.dir, "phases", "2-q");
  mkdirSync(join(other, "stories"), { recursive: true });
  writeFileSync(join(other, "stories", "01-x.md"), "---\nid: S9\nstatus: todo\n---\n");

  // Act
  const next = nextStoryFile(init, phaseDir, "A new story");

  // Assert: the id and file name are taken, and asking again before writing gives the same answer
  assert.equal(next.id, "S10");
  assert.equal(next.path, join(phaseDir, "stories", "03-a-new-story.md"));
  writeFileSync(next.path, `---\nid: ${next.id}\nstatus: todo\n---\n`);
  assert.equal(nextStoryFile(init, phaseDir, "Another").id, "S11");
  assert.equal(nextStoryFile(init, phaseDir, "Another").path, join(phaseDir, "stories", "04-another.md"));
});

for (const [name, event, why] of [
  ["a failed turn", reply("Result: pass", { kind: "failed", message: "boom" }), /boom/],
  ["a canceled turn", reply("Result: pass", { kind: "canceled" }), /stopped|canceled/i],
] as const) {
  test(`${name} writes acceptance failed with the reason and files no story`, async () => {
    // Arrange
    const { phaseDir, init } = setup(["merged", "merged"], "running");

    // Act
    await finishAcceptance(init, phaseDir, event);

    // Assert
    assert.equal(phaseMeta(phaseDir).acceptance, "failed");
    assert.match(readSection(phaseText(phaseDir), "Acceptance"), why);
    assert.equal(readStoryFiles(phaseDir).length, 2);
    assert.match(indexOf(init), /failed/);
  });
}

// The loop's advance starts the check when the phase is fully merged but not yet accepted.
test("advance starts one acceptance agent for a fully merged phase that is pending, and says so", async () => {
  // Arrange: loop on, phase merged, acceptance pending
  const { ctx, host, created, init } = started(["merged", "merged"], "pending");
  writeFrontmatter(join(init.dir, "initiative.md"), { loop: "on" });

  // Act
  const result = await advance(ctx, host, DEFAULT_LOOP_CONFIG, init);

  // Assert
  assert.match(result.reason, /checking Phase 1 against its goal/);
  assert.equal(created.length, 1);
  assert.equal(created[0].labels["loop-step"], "acceptance");
});

test("two overlapping runs for one pending check start one agent", async () => {
  // Arrange
  const { run, created, phaseDir } = started(["merged", "merged"], "pending");

  // Act: both start before either has finished its awaits
  await Promise.all([run(), run()]);

  // Assert
  assert.equal(created.length, 1);
  assert.equal(phaseMeta(phaseDir).acceptance, "running");
  assert.equal(phaseMeta(phaseDir).acceptance_agent, "n1");
});

test("a turn end from an agent phase.md no longer records leaves the verdict alone", async () => {
  // Arrange: the current check is run by a2; a1 ended late
  const { phaseDir, init } = setup(["merged", "merged"], "running");
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance_agent: "a2" });

  // Act
  await finishAcceptance(init, phaseDir, reply("Result: pass"));

  // Assert: still running, nothing written
  assert.equal(phaseMeta(phaseDir).acceptance, "running");
  assert.ok(!phaseText(phaseDir).includes("## Acceptance"));
});

test("a turn end labelled for the acceptance step lands in that phase's phase.md, and with no phase label writes nothing", async () => {
  // Arrange: a repo with an initiative under .harness, and an agent labelled for the check
  const root = mkdtempSync(join(tmpdir(), "phase-acceptance-route-"));
  roots.push(root);
  const dir = join(root, ".harness", "initiatives", "t");
  const phaseDir = join(dir, "phases", "1-p");
  mkdirSync(join(phaseDir, "stories"), { recursive: true });
  writeFileSync(join(dir, "initiative.md"), "---\ntitle: T\n---\n");
  writeFileSync(join(phaseDir, "phase.md"), "---\nphase: 1\nacceptance: running\nacceptance_agent: a1\n---\n");
  writeFileSync(join(phaseDir, "stories", "01-s.md"), "---\nid: S1\nstatus: merged\n---\n");
  const labels = { kind: KIND, "loop-repo": root, "loop-initiative": "t", "loop-step": "acceptance" };
  // A stray phases/phase.md that records a2 as its agent: the old code, with no phase label, would write its verdict here.
  const stray = join(dir, "phases", "phase.md");
  const strayText = "---\nacceptance: running\nacceptance_agent: a2\n---\n";
  writeFileSync(stray, strayText);
  const { ctx } = started(["merged"], "pending");
  const fake = fakeLoopHost([{ id: "a1", labels: { ...labels, "loop-phase": "1-p" } }, { id: "a2", labels }]);
  const methods = turnEndMethods(ctx);

  // Act
  await methods.onTurnEnded(fake.host, reply("Result: pass") as LoopTurnEnded);
  await methods.onTurnEnded(fake.host, { ...reply("Result: pass"), agentId: "a2" } as LoopTurnEnded);

  // Assert: the labelled phase has its verdict; no stray phases/phase.md
  assert.equal(phaseMeta(phaseDir).acceptance, "pass");
  assert.equal(readFileSync(stray, "utf8"), strayText);
});

// Property: gap lines built from generated titles and details survive the parser.
test("parseAcceptance round-trips generated gap titles and details", () => {
  // A small seeded generator, so a failing case reproduces.
  let seed = 12345;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 .,/()";
  const word = (min: number) => {
    const len = min + rand(20);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[rand(alphabet.length)];
    return out.replace(/\s+/g, " ").trim() || "x";
  };
  for (let run = 0; run < 200; run++) {
    const gaps = Array.from({ length: 1 + rand(5) }, () => ({ title: word(1), detail: word(1) }));
    const text = ["Some intro.", "Result: gaps", ...gaps.map((g) => `- Gap: ${g.title} — ${g.detail}`)].join("\n");
    assert.deepEqual(parseAcceptance(text), { kind: "gaps", gaps }, text);
  }
});

// The verdict is an initiative-level decision: no story, so the line carries story null.
const acceptanceLines = (init: { dir: string }) => readActivity([activityFile(init.dir)]).filter((entry) => entry.kind === "acceptance").reverse();

test("a pass writes an acceptance line with no story, by acceptance, saying the phase passed", async () => {
  // Arrange
  const { phaseDir, init } = setup(["merged", "merged"], "running");

  // Act
  await finishAcceptance(init, phaseDir, reply("Looked at it.\nResult: pass"), undefined, summaryDeps());

  // Assert
  const [line, ...rest] = acceptanceLines(init);
  assert.equal(rest.length, 0);
  assert.equal(line!.story, null);
  assert.equal(line!.by, "acceptance");
  assert.equal(line!.who, "loop");
  assert.match(line!.text, /^Acceptance passed Phase 1/);
  assert.ok(line!.why);
});

test("gaps write an acceptance line whose why names the gap stories filed", async () => {
  // Arrange
  const { phaseDir, init } = setup(["merged", "merged"], "running");

  // Act
  await finishAcceptance(init, phaseDir, reply("Result: gaps\n- Gap: Missing part 1 — detail 1\n- Gap: Missing part 2 — detail 2"));

  // Assert
  const [line, ...rest] = acceptanceLines(init);
  assert.equal(rest.length, 0);
  assert.match(line!.text, /^Acceptance found 2 gaps in Phase 1/);
  assert.match(line!.why!, /Missing part 1/);
  assert.match(line!.why!, /Missing part 2/);
});

test("a failed acceptance turn writes an acceptance line with the reason", async () => {
  const { phaseDir, init } = setup(["merged", "merged"], "running");

  await finishAcceptance(init, phaseDir, reply("Result: pass", { kind: "failed", message: "boom" }));

  const [line, ...rest] = acceptanceLines(init);
  assert.equal(rest.length, 0);
  assert.match(line!.text, /^Acceptance failed for Phase 1/);
  assert.match(line!.why!, /boom/);
});

test("an unreadable reply writes an acceptance line that says it will be asked again, then that it blocked", async () => {
  // Arrange: two unreadable replies in a row, as the retry cap allows one retry
  const { phaseDir, init } = setup(["merged", "merged"], "running");

  // Act
  await finishAcceptance(init, phaseDir, reply("no verdict here"));
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance: "running", acceptance_agent: "a1" });
  await finishAcceptance(init, phaseDir, reply("still none"));

  // Assert
  const [first, second, ...rest] = acceptanceLines(init);
  assert.equal(rest.length, 0);
  assert.match(first!.text, /unreadable.*asked again/i);
  assert.match(second!.text, /unreadable.*blocked/i);
});

test("a late turn end from an old acceptance agent writes no acceptance line", async () => {
  const { phaseDir, init } = setup(["merged", "merged"], "running");
  writeFrontmatter(join(phaseDir, "phase.md"), { acceptance_agent: "a2" });

  await finishAcceptance(init, phaseDir, reply("Result: pass"));

  assert.deepEqual(acceptanceLines(init), []);
});

test("the acceptance line names the profile the check started on", async () => {
  // Arrange: start a check, then finish it with a pass.
  const { run, phaseDir, init } = started(["merged", "merged"], "pending");
  await run();
  const model = phaseMeta(phaseDir).acceptance_model;
  assert.ok(model, "the start records which profile judged");

  // Act
  await finishAcceptance(init, phaseDir, { ...reply("Result: pass"), agentId: "n1" }, undefined, summaryDeps());

  // Assert: the line is by that profile, not the generic step name.
  const [line] = acceptanceLines(init);
  assert.equal(line!.by, model);
});

// A pass files a Summary in phase.md (A6); the injected deps keep it off the real home, telemetry file and `gh`.
const summaryDeps = () => {
  const home = mkdtempSync(join(tmpdir(), "phase-acceptance-home-"));
  roots.push(home);
  const gh = async () => "diff --git a/docs/agent-loop-gaps.md b/docs/agent-loop-gaps.md\n+++ b/docs/agent-loop-gaps.md\n+| AGG-3 | Hierarchical agents | Composed result | ✅ | x |\n";
  return { home, telemetryFile: join(home, "none.jsonl"), now: new Date("2026-12-14T10:00:00Z"), gh };
};

test("a pass writes one Summary in phase.md, a second pass replaces it", async () => {
  // Arrange: a running check on a merged phase
  const { phaseDir, init } = setup(["merged", "merged"], "running");
  readStoryFiles(phaseDir).forEach((story, i) => { writeFrontmatter(story.path, { pr: String(11 + i) }); });
  const deps = summaryDeps();

  // Act: the verdict arrives twice
  await finishAcceptance(init, phaseDir, reply("Result: pass"), undefined, deps);
  await finishAcceptance(init, phaseDir, reply("Result: pass"), undefined, deps);

  // Assert: one Summary naming the gap row, one Acceptance
  const text = phaseText(phaseDir);
  assert.equal(text.match(/^## Summary$/gm)?.length, 1);
  assert.equal(text.match(/^## Acceptance$/gm)?.length, 1);
  assert.match(readSection(text, "Summary"), /AGG-3 Composed result: ✅/);
  assert.match(readSection(text, "Summary"), /### Shipped/);
});

for (const [name, text] of [
  ["gaps", "Result: gaps\n- Gap: Missing part — detail"],
  ["an unreadable reply", "I am not sure."],
  ["a failed turn", "Result: pass"],
] as const) {
  test(`${name} write no Summary`, async () => {
    // Arrange
    const { phaseDir, init } = setup(["merged", "merged"], "running");

    // Act
    const event = name === "a failed turn" ? reply(text, { kind: "failed", message: "boom" }) : reply(text);
    await finishAcceptance(init, phaseDir, event, undefined, summaryDeps());

    // Assert: the verdict is filed (so the hook ran) but there is no Summary
    assert.notEqual(phaseMeta(phaseDir).acceptance, "running");
    assert.equal(phaseText(phaseDir).includes("## Summary"), false);
  });
}
