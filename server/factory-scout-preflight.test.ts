import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { readMarker } from "../shared/story-method";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { sliceDir } from "./factory-layout";
import { evidenceFingerprint, type PackGuardPorts, packGuardGate } from "./factory-pack-guard";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { type GuardJob, loadPackGuardProgram, PACK_GUARD_RUNNER } from "./pack-guard-program";
import { httpProbe, preflightFailText, preflightProblems } from "./factory-preflight";
import { buildDoneCount, buildDoneSignal, deltaReviewLines, DIAGNOSIS_LINE } from "./factory-phases";
import { diagnosisCount, failingChecks, failsOnBase, noteFailedRound, roundCapGate, sameChecks } from "./factory-stuck-cap";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { scoutProvesNoGap } from "./quickpress-rea-factory";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { checkReaEvidencePack, consistencyProblems, DEFAULT_REA_EVIDENCE_REL } from "./quickpress-rea-pack-check";
import { CAPTURE_STAMP_LINE, FORMAT_LINE, PACK_GUARD_LINE, PACK_RULES_LINE, REVIEW_STAMP_LINE, TOOL_RECORD_LINE, checkSliceReaPack, isReaScout, quickpressSeatLines } from "./quickpress-rea-factory";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string | Buffer) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

const EV = `ev_${"a".repeat(64)}`;
const EV2 = `ev_${"b".repeat(64)}`;
const UNK = `unk_${"c".repeat(64)}`;
const UNK_STRAY = `unk_${"d".repeat(64)}`;

// A PNG header of the given size (enough for the size check).
function png(width: number, height: number): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0);
  head.writeUInt32BE(0x0d0a1a0a, 4);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

const contract = ({ b1 = `pass | settings export \`${EV2}\`` , open = `count 1 | \`${UNK}\``, extra = "" } = {}) =>
  [
    "# Scout contract",
    "",
    `Evidence: \`${EV}\`, \`${EV2}\`. Facts: \`settings-after.json\`. Shot: \`screenshots/panel.png\`.`,
    extra,
    "",
    "## REA sign-off",
    "",
    "| Check | Result | Evidence |",
    "|---|---|---|",
    `| A1 post identity | pass | page 1 — \`${EV}\` |`,
    `| B1 meta vs harness | ${b1} |`,
    `| C1 editor shows slice | pass | \`${EV}\` |`,
    `| D1 static vs runtime | unknown | \`${UNK}\` |`,
    `| Open unknowns | ${open} |`,
    "",
    "**Reviewer:** builder seat.",
  ].join("\n");

// A pack that agrees with itself; the options break one thing each.
function pack(options: { contractText?: string; stored?: string; shot?: [number, number]; listed?: [number, number] | null; unknown?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pack-"));
  roots.push(dir);
  put(join(dir, "contract.md"), options.contractText ?? contract());
  put(join(dir, "rea-evidence-bundle.json"), JSON.stringify({ records: [{ evidence_id: EV }, { evidence_id: EV2 }] }));
  put(join(dir, "unknowns.json"), JSON.stringify({ open_unknowns: [{ unknown_id: UNK, question: options.unknown ?? "QuickPress panel geometry was not measured." }] }));
  put(join(dir, "settings-after.json"), JSON.stringify({ settings: { _cssId: options.stored ?? "" } }));
  const [w, h] = options.shot ?? [1280, 900];
  put(join(dir, "screenshots", "panel.png"), png(w, h));
  const listed = options.listed === undefined ? [w, h] : options.listed;
  put(join(dir, "capture-viewports.json"), JSON.stringify({ shots: listed ? [{ file: "screenshots/panel.png", width: listed[0], height: listed[1] }] : [] }));
  return dir;
}

test("a pack that agrees with itself passes the consistency check", () => {
  const dir = pack();
  assert.deepEqual(checkReaEvidencePack({ packDir: dir }), { ok: true, reasons: [] });
});

test("the consistency check catches what the Grok pack review kept sending back", () => {
  const passNoEvidence = pack({ contractText: contract({ b1: "pass | default export matches the scaffold" }) });
  assert.match(consistencyProblems(passNoEvidence, readFileSync(join(passNoEvidence, "contract.md"), "utf8")).join("\n"), /B1 is marked pass but cites no ev_/);

  const passWithOpen = pack({ contractText: contract({ b1: `pass | live export \`${EV2}\`; text absent (\`${UNK}\`)` }) });
  assert.match(checkReaEvidencePack({ packDir: passWithOpen }).reasons.join("\n"), new RegExp(`B1 is marked pass but cites ${UNK}, still listed as open`));
  const unknownWithOpen = pack({ contractText: contract({ b1: `unknown | live export \`${EV2}\`; text absent (\`${UNK}\`)` }) });
  assert.equal(checkReaEvidencePack({ packDir: unknownWithOpen }).ok, true, "an unknown row may cite an open unknown");

  const stray = pack({ contractText: contract({ extra: `Also \`${UNK_STRAY}\`.` }) });
  assert.match(checkReaEvidencePack({ packDir: stray }).reasons.join("\n"), new RegExp(`cites ${UNK_STRAY} but it is not in unknowns.json`));

  const count = pack({ contractText: contract({ open: `count 2 | \`${UNK}\`` }) });
  assert.match(checkReaEvidencePack({ packDir: count }).reasons.join("\n"), /says 2 open unknown\(s\) but lists 1/);

  const missingFacts = pack({ contractText: contract({ extra: "See `html-tag-facts.json`." }) });
  assert.match(checkReaEvidencePack({ packDir: missingFacts }).reasons.join("\n"), /cites html-tag-facts\.json but it is not in the pack/);

  const unlisted = pack({ listed: null });
  assert.match(checkReaEvidencePack({ packDir: unlisted }).reasons.join("\n"), /panel\.png \(1280x900\) is not listed in capture-viewports\.json/);

  const wrongSize = pack({ shot: [1356, 943], listed: [1280, 900] });
  assert.match(checkReaEvidencePack({ packDir: wrongSize }).reasons.join("\n"), /says panel\.png is 1280x900 but the file is 1356x943/);

  const contradiction = pack({ stored: "rib158-anchor", unknown: "Typing the CSS ID did not write _cssId to the settings." });
  assert.match(checkReaEvidencePack({ packDir: contradiction }).reasons.join("\n"), /says _cssId was not written, but settings-after\.json stores a value/);

  const shorthand = pack({ contractText: contract({ extra: "Runs: `settings-after.json` / `-run2.json`." }) });
  assert.equal(checkReaEvidencePack({ packDir: shorthand }).ok, true, "a `-run2.json` shorthand is not a file name");
});

test("build-done counts as a line or a bullet, and a scout's next round needs a new one", () => {
  assert.equal(buildDoneCount("build-done\n"), 1);
  assert.equal(buildDoneCount("- `build-done`: pack complete\n- **build-done** (attempt 2)\n"), 2);
  assert.equal(buildDoneCount("- builder stopped (no `build-done`)\n**Status: BLOCKED. Not `build-done`.**\n"), 0);
  const slice = (proof: string, seen: number) => ({ proof, state: parseSliceState({ build_done_seen: String(seen) }) }) as FactorySlice;
  assert.equal(buildDoneSignal(slice("build-done\n", 1), null), false, "last round's build-done");
  assert.equal(buildDoneSignal(slice("build-done\n- build-done: fixes\n", 1), null), true);
});

// A one-slice factory. `mission` is the mission id: quickpress-rea turns on the REA scout routing.
function factory({ mission = "quickpress-rea", missionMeta = "round_cap: 3", kind = "scout", phase = "build", state = "", proof = "", story = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scout-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@denmercs/orchestrator" }));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  const home = join(root, ".harness", "factory");
  put(join(home, "project.md"), "Ship the thing.\n");
  put(join(home, "missions", mission, "mission.md"), `---\n${missionMeta}\n---\nOutcome: one slice lands.\n`);
  // quickpress-rea seats start only on the models its pipeline.json names (server/mission-models.ts).
  if (mission === "quickpress-rea") {
    put(
      join(home, "missions", mission, "pipeline.json"),
      JSON.stringify({
        steps: { plan: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" }, review: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" }, implement: { provider: "cursor/composer-2.5" } },
        seats: { reviewer: { provider: "cursor/gemini-4-neon", thinkingOptionId: "medium" } },
      }),
    );
  }
  const dir = sliceDir(root, mission, "s1");
  put(join(dir, "spec.md"), "Capture the Bricks advanced tab.\n");
  put(join(dir, "proof.md"), proof);
  const storyFile = join(root, "story.md");
  if (story) put(storyFile, `---\n${story}\n---\n# Story\n`);
  put(join(dir, "state.md"), `---\nphase: ${phase}\nrun: on\nkind: ${kind}\nworktree: ${worktree}\n${story ? `story: ${storyFile}\n` : ""}${state}\n---\n`);
  return { root, worktree, dir, stateFile: join(dir, "state.md"), storyFile, mission };
}

const fields = (file: string) => frontmatter(readFileSync(file, "utf8"));

function ports(known: Record<string, { status: string; attentionReason?: string }> = {}, extra: Partial<TickPaseo> = {}) {
  const created: { id: string; prompt: string }[] = [];
  const said: string[] = [];
  const paseo: TickPaseo = {
    steps: {
      api: {} as NonNullable<TickPaseo["steps"]>["api"],
      readPipeline: async () => ({ phases: DEFAULT_PHASES, sources: [] }),
      readAgentConfig: async () => FALLBACK_AGENT_CONFIG,
    },
    steer: async (line) => void said.push(line),
    agents: {
      ref: (id: string) => ({ refresh: async () => (known[id] ? { agent: known[id] } : null) }),
      create: async (spec: { prompt: string }) => {
        const id = `new-${created.length + 1}`;
        created.push({ id, prompt: spec.prompt });
        known[id] = { status: "running" };
        return { id };
      },
    } as unknown as TickPaseo["agents"],
    ...extra,
  };
  return { paseo, created, said };
}

test("an REA scout in build gets the capture builder seat, never the loop's Plan step", async () => {
  const { root } = factory({ story: "id: s1" });
  const { paseo, created } = ports();
  const result = await runFactoryTick(root, paseo);
  assert.equal(result.kind, "restarted");
  assert.equal(created.length, 1);
  assert.match(created[0]!.prompt, /You are the builder seat/);
  assert.ok(created[0]!.prompt.includes(FORMAT_LINE), "builder formats before build-done");
  assert.ok(created[0]!.prompt.includes(PACK_RULES_LINE), "scout builder knows the pack rules");
  assert.ok(created[0]!.prompt.includes(PACK_GUARD_LINE), "scout builder knows its pack guard spec must fail without the evidence");
  assert.match(PACK_GUARD_LINE, /fail when a cited evidence file is removed/);
  assert.match(PACK_GUARD_LINE, /`unknown`.*`unk_\*`/);
  assert.match(PACK_GUARD_LINE, /reading the value back/);
});

test("a scout whose pack disagrees with itself goes back to its builder with the fix list, not to review", async () => {
  const packDir = pack({ contractText: contract({ b1: "pass | default export matches the scaffold" }) });
  const { root, worktree, dir, stateFile, storyFile } = factory({
    phase: "test",
    state: `agent: qa1\nevidence: ${packDir}\nbuild_done_seen: 1`,
    proof: "build-done\n",
    story: "id: s1\nstep: rea-scout",
  });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-done\n");
  const { paseo, created } = ports({ qa1: { status: "idle", attentionReason: "finished" } });

  const back = await runFactoryTick(root, paseo);
  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "build" });
  const state = fields(stateFile);
  assert.equal(state.phase, "build");
  assert.equal(state.failed_rounds, "1");
  assert.match(readFileSync(join(dir, "fix-list.md"), "utf8"), /B1 is marked pass but cites no ev_/);
  assert.equal(fields(storyFile).step, "rea-scout");

  // Last round's build-done does not end this round: the builder seat starts, told only what is open.
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 1);
  assert.match(created[0]!.prompt, /fixes only what the last round left open/);
  assert.match(created[0]!.prompt, /B1 is marked pass/);
  assert.equal(fields(stateFile).phase, "build");
});

test("scoutProvesNoGap reads a no-gap line or bullet, not the words inside a sentence", () => {
  assert.equal(scoutProvesNoGap("build-done\nno-gap\n"), true);
  assert.equal(scoutProvesNoGap("- `no-gap`: #1092 covers it\n"), true);
  assert.equal(scoutProvesNoGap("We found no-gap claims weak.\nbuild-done\n"), false);
});

test("a scout that proves no gap goes to review without an evidence pack", async () => {
  const { root, worktree, stateFile } = factory({
    phase: "test",
    state: "agent: qa1\nbuild_done_seen: 0",
    proof: "build-done\nno-gap\n",
    story: "id: s1\nstep: rea-scout",
  });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-done\n");
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } });

  assert.deepEqual(await runFactoryTick(root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(fields(stateFile).failed_rounds, undefined);
});

test("a scout test-done is processed after the QA agent is cleared so the tick does not respawn another Test seat", async () => {
  const packDir = pack({ contractText: contract({ b1: "pass | default export matches the scaffold" }) });
  const { root, worktree } = factory({
    phase: "test",
    state: `evidence: ${packDir}\nbuild_done_seen: 1\nhead: abc111`,
    proof: "build-done\nQA round.\n",
    story: "id: s1\nstep: rea-scout",
  });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-done\n");
  const { paseo, created } = ports();
  const back = await runFactoryTick(root, paseo);
  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(created.length, 0, "no extra Test seat after a verdict the factory can read");
  assert.match(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker ?? "", /implement-done/);
});

test("a scout whose review passes on commits that landed after QA passed goes back to Test, not ready", async () => {
  const { root, worktree, stateFile } = factory({
    phase: "review",
    state: "agent: rv1",
    proof: "build-done\nQA round.\n",
    story: "id: s1\nstep: review\nround: 1",
  });
  const git = (...args: string[]) => spawnSync("git", args, { cwd: worktree }).stdout.toString().trim();
  git("init", "-q");
  git("config", "user.email", "test@test");
  git("config", "user.name", "test");
  put(join(worktree, "tracked.txt"), "v1\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "QA passed here");
  writeFrontmatter(stateFile, { qa_verdict_head: git("rev-parse", "HEAD") });
  put(join(worktree, "tracked.txt"), "v2\n");
  git("commit", "-qam", "landed after QA");
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Status\nreview-done\n");
  const { paseo, created } = ports({ rv1: { status: "idle", attentionReason: "finished" } });

  const back = await runFactoryTick(root, paseo);

  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "test" });
  assert.equal(created.length, 0);
  assert.equal(fields(stateFile).ready, undefined);
  assert.equal(fields(stateFile).qa_verdict_head, undefined);
  assert.equal(readMarker(readFileSync(join(worktree, ".harness", "state.md"), "utf8")).marker, "implement-done");
});

test("a clean REA scout review closes audit-done: phase done, run off, the story marked and the manager told", async () => {
  const packDir = pack();
  const { root, worktree, stateFile, storyFile } = factory({
    phase: "review",
    state: `agent: rv1\nevidence: ${packDir}\nrea_pack: pass`,
    proof: "build-done\nQA round.\n",
    story: "id: s1\nstep: review\nround: 1",
  });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Review findings\n\n## Status\nreview-done\n");
  const { paseo, created, said } = ports({ rv1: { status: "idle", attentionReason: "finished" } });

  const back = await runFactoryTick(root, paseo);

  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "done" });
  const state = fields(stateFile);
  assert.equal(state.phase, "done");
  assert.equal(state.run, "off");
  assert.equal(state.ready, "ci");
  assert.equal(state.verdict, "audit-done");
  assert.equal(state.agent, undefined);
  assert.equal(fields(storyFile).status, "audit-done");
  assert.equal(created.length, 0);
  assert.ok(said.some((line) => /audit-done/.test(line)), "the manager hears the scout closed");

  // Closed is closed: the next pass starts nothing on it.
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 0);
});

test("a scout's failed review goes back to its builder seat, not to an Implement round", async () => {
  const { root, worktree, dir, stateFile, storyFile } = factory({
    phase: "review",
    state: "agent: rv1",
    proof: "build-done\n",
    story: "id: s1\nstep: review\nround: 1",
  });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Review findings\n- [ ] blocking: contract.md:26 — CSS ID save contradicts the facts file\n\n## Status\nreview-failed\n");
  const { paseo } = ports({ rv1: { status: "idle", attentionReason: "finished" } });
  const back = await runFactoryTick(root, paseo);
  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(fields(stateFile).scout_review_fails, "1");
  assert.match(readFileSync(join(dir, "fix-list.md"), "utf8"), /CSS ID save contradicts/);
  assert.equal(fields(storyFile).step, "rea-scout");
});

test("only an explicit kind: scout in the QuickPress mission gets the REA scout routing", () => {
  const as = (f: ReturnType<typeof factory>): FactorySlice => ({ id: "s1", mission: f.mission, state: parseSliceState(fields(f.stateFile)), spec: "", design: "", proof: "" });
  const qp = factory();
  assert.equal(isReaScout(qp.root, as(qp)), true);
  const other = factory({ mission: "other" });
  assert.equal(isReaScout(other.root, as(other)), false, "other missions keep the loop steps");
  const ship = factory({ kind: "ship" });
  assert.equal(isReaScout(ship.root, as(ship)), false);
  const noKind = factory();
  put(noKind.stateFile, readFileSync(noKind.stateFile, "utf8").replace("kind: scout\n", ""));
  assert.equal(isReaScout(noKind.root, as(noKind)), false, "a slice with no kind is not routed as an REA scout");
  const scoutFix = factory({ kind: "scout-fix" });
  assert.equal(isReaScout(scoutFix.root, as(scoutFix)), true, "kind: scout-fix is an REA scout follow-up");
});

test("a setup that does not answer starts no seat and spends no round; it clears itself once it answers", async () => {
  const { root, stateFile } = factory({ missionMeta: "round_cap: 3\npreflight: http://127.0.0.1:8888/, http://127.0.0.1:9444/json/version", story: "id: s1" });
  let down = true;
  const probe = async (url: string) => (down && url.includes("8888") ? "HTTP 500" : null);
  const { paseo, created, said } = ports({}, { probe });

  const first = await runFactoryTick(root, paseo);
  assert.equal(first.kind, "waiting");
  assert.match((first as { why: string }).why, /setup check failed: http:\/\/127\.0\.0\.1:8888\/: HTTP 500/);
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 0, "no seat starts");
  const held = fields(stateFile);
  assert.match(held.setup_hold ?? "", /8888/);
  assert.ok(held.setup_since);
  assert.equal(held.failed_rounds, undefined, "no round is spent");
  assert.equal(said.filter((line) => line.includes("waiting on its setup")).length, 1, "the manager hears once");

  down = false;
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 1);
  assert.equal(fields(stateFile).setup_hold, undefined);
});

test("a page that answers 200 but shows a broken-setup marker fails the setup check, naming the marker", async () => {
  let page = "<html><body>Stylesheet is missing</body></html>";
  const server = createServer((_req, res) => res.end(page));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/`;
    assert.match((await httpProbe(url)) ?? "", /answers HTTP 200 but the page says "Stylesheet is missing"/);
    assert.match((await preflightProblems([url]))[0], /Stylesheet is missing/);
    page = "<html><body>There has been a critical error on this website.</body></html>";
    assert.match((await httpProbe(url)) ?? "", /critical error/);
    page = "<html><body>Custom maintenance banner</body></html>";
    assert.equal(await httpProbe(url), null, "an unknown message passes by default");
    assert.match((await httpProbe(url, ["MAINTENANCE banner"])) ?? "", /MAINTENANCE banner/, "markers match case-insensitively");
    page = "<html><body>Home</body></html>";
    assert.equal(await httpProbe(url), null, "a healthy page passes");
  } finally {
    server.close();
  }
  const f = factory({ missionMeta: "round_cap: 3\npreflight_fail_text: Maintenance banner, Theme not active" });
  const marks = preflightFailText(f.root, { id: "s1", mission: f.mission } as FactorySlice);
  assert.ok(marks.includes("Stylesheet is missing"), "defaults stay");
  assert.ok(marks.includes("Maintenance banner") && marks.includes("Theme not active"), "the mission adds its own");
});

test("a 200 page with a broken-setup marker holds the slice with the marker named, and clears when the page is healthy", async () => {
  const { root, stateFile } = factory({ missionMeta: "round_cap: 3\npreflight: http://127.0.0.1:8888/\npreflight_fail_text: Theme not active", story: "id: s1" });
  let body = "Theme not active";
  // Gets the fail text the gate computed from the mission, like the real probe.
  const probe = async (_url: string, failText: string[] = []) => {
    const hit = failText.find((marker) => body.includes(marker));
    return hit ? `answers HTTP 200 but the page says "${hit}"` : null;
  };
  const { paseo, created } = ports({}, { probe });
  const first = await runFactoryTick(root, paseo);
  assert.equal(first.kind, "waiting");
  assert.match((first as { why: string }).why, /page says "Theme not active"/);
  assert.equal(created.length, 0);
  assert.equal(fields(stateFile).failed_rounds, undefined, "no round is spent");
  body = "ok";
  await runFactoryTick(root, paseo);
  assert.equal(created.length, 1);
  assert.equal(fields(stateFile).setup_hold, undefined);
});

test("the same browser check failing again with no new Diagnosis line is no progress; a diagnosis earns the next try", async () => {
  const blind = factory({ kind: "ship" });
  const slice = (f: ReturnType<typeof factory>): FactorySlice => ({
    id: "s1",
    mission: f.mission,
    state: parseSliceState(frontmatter(readFileSync(f.stateFile, "utf8"))),
    spec: "",
    design: "",
    proof: readFileSync(join(f.dir, "proof.md"), "utf8"),
  });
  noteFailedRound(blind.root, slice(blind), "test", 'Playwright `-g "Group position"` fail — #quick-builder-root never attached');
  assert.equal(await roundCapGate(blind.root, slice(blind), {}), null);
  noteFailedRound(blind.root, slice(blind), "test", 'Playwright `-g "Group position"` fail — sticky surface not visible on the canvas');
  assert.equal((await roundCapGate(blind.root, slice(blind), {}))?.kind, "waiting");
  assert.equal(fields(blind.stateFile).stuck_reason, "no-progress");

  const diagnosed = factory({ kind: "ship" });
  noteFailedRound(diagnosed.root, slice(diagnosed), "test", 'Playwright `-g "Group position"` fail — root never attached');
  put(join(diagnosed.dir, "logs", "error-context-2.md"), "locator waited for .is-position-sticky\n");
  put(join(diagnosed.dir, "proof.md"), "Diagnosis: theme.json does not enable sticky, so core never adds the class (logs/error-context-2.md)\n");
  noteFailedRound(diagnosed.root, slice(diagnosed), "test", 'Playwright `-g "Group position"` fail — sticky surface not visible');
  assert.equal(await roundCapGate(diagnosed.root, slice(diagnosed), {}), null, "a new diagnosis earns the next round");

  // A Diagnosis line whose cited file doesn't exist is no evidence: still a blind retry.
  const unproven = factory({ kind: "ship" });
  noteFailedRound(unproven.root, slice(unproven), "test", 'Playwright `-g "Group position"` fail — root never attached');
  put(join(unproven.dir, "proof.md"), "Diagnosis: probably a timing issue (logs/error-context-9.md)\n");
  noteFailedRound(unproven.root, slice(unproven), "test", 'Playwright `-g "Group position"` fail — sticky surface not visible');
  assert.equal((await roundCapGate(unproven.root, slice(unproven), {}))?.kind, "waiting", "a diagnosis citing no real file earns nothing");
});

test("failing checks are read from spec files and -g titles; diagnosis lines are counted", () => {
  assert.deepEqual(failingChecks(['playwright e2e\\quick-builder.inspector.spec.ts -g "group position" fail']), ["-g group position", "e2e/quick-builder.inspector.spec.ts"]);
  assert.equal(sameChecks(["e2e/a.spec.ts times out"], ["e2e/a.spec.ts element not found"]), true);
  assert.equal(sameChecks(["e2e/a.spec.ts times out"], ["e2e/b.spec.ts times out"]), false);
  assert.equal(sameChecks(["no checks named here"], ["no checks named here either"]), false);
  assert.equal(diagnosisCount("- Diagnosis: x\n**Diagnosis:** y\nno diagnosis here\n"), 2);
  assert.match(DIAGNOSIS_LINE, /Diagnosis:/);
});

test("a pack must carry the files its checks read and state its open unknowns count", () => {
  // Arrange: one pack missing unknowns.json, one missing capture-viewports.json, one with no count on the row
  const noUnknowns = pack();
  rmSync(join(noUnknowns, "unknowns.json"));
  const noViewports = pack();
  rmSync(join(noViewports, "capture-viewports.json"));
  const noCount = pack({ contractText: contract({ open: `\`${UNK}\`` }) });
  // Act + Assert
  assert.match(checkReaEvidencePack({ packDir: noUnknowns }).reasons.join("\n"), /missing unknowns\.json/);
  assert.match(checkReaEvidencePack({ packDir: noViewports }).reasons.join("\n"), /no capture-viewports\.json/);
  assert.match(checkReaEvidencePack({ packDir: noCount }).reasons.join("\n"), /Open unknowns row states no count/);
});

test("the spec's Pack must show is checked for every story: files present, keys filled or named by an unknown", () => {
  // Arrange: a pack whose settings store _cssId but no _cssClasses, and a spec that asks for both plus a front render
  const dir = pack({ stored: "anchor" });
  const spec = (extra = "") =>
    ["# Scout", "", "## Pack must show", "", "- `settings-after.json`: `_cssId`, `_cssClasses`", "- `front-render.html`", extra, "", "## Notes", "- `not-a-pack-item.json`"].join("\n");
  // Act
  const missing = checkReaEvidencePack({ packDir: dir, specText: spec() }).reasons.join("\n");
  put(join(dir, "front-render.html"), "<div id=anchor></div>");
  put(join(dir, "unknowns.json"), JSON.stringify([{ unknown_id: UNK, question: "QuickPress panel geometry was not measured; the reference never stores _cssClasses for a container." }]));
  const answered = checkReaEvidencePack({ packDir: dir, specText: spec() });
  // Assert: the gaps are named; once captured or named by an unknown, the pack passes; other sections are not read
  assert.match(missing, /settings-after\.json has no non-empty _cssClasses/);
  assert.match(missing, /lists front-render\.html, but it is not in the pack/);
  assert.doesNotMatch(missing, /_cssId|not-a-pack-item/);
  assert.equal(answered.ok, true, answered.reasons.join("\n"));
});

test("a failed review saves its findings, and the next reviewer re-checks them and reviews only what changed", async () => {
  // Arrange: a review that failed with one open finding
  const { root, worktree, dir } = factory({ phase: "review", state: "agent: rv1", proof: "build-done\n", story: "id: s1\nstep: review\nround: 1" });
  put(join(worktree, ".harness", "state.md"), "# S\n\n## Review findings\n- [ ] blocking: contract.md:26 — CSS ID save contradicts the facts file\n\n## Status\nreview-failed\n");
  const { paseo } = ports({ rv1: { status: "idle", attentionReason: "finished" } });
  assert.deepEqual(deltaReviewLines(dir), [], "a first review gets no delta lines");
  // Act
  await runFactoryTick(root, paseo);
  // Assert: the findings are kept and the next reviewer is told to re-check them and stay on the changes
  assert.match(readFileSync(join(dir, "review-last.md"), "utf8"), /CSS ID save contradicts/);
  const lines = deltaReviewLines(dir).join("\n");
  assert.match(lines, /re-review[\s\S]*CSS ID save contradicts/);
  assert.match(lines, /new blocking finding only for lines changed since that review/);
});

test("when every failing check also fails on the base branch, the slice is held for its setup and no round is spent", async () => {
  // Arrange: QA failed one check and found it failing on base too
  const { root, worktree, stateFile } = factory({ kind: "ship", phase: "test", state: "agent: qa1", proof: "build-done\n", story: "id: s1\nstep: implement\nround: 1" });
  put(join(worktree, ".harness", "state.md"), '# S\n\n## Status\ntest-failed\ne2e/panel.spec.ts -g "Group position" times out base: fail\n');
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } });
  // Act
  await runFactoryTick(root, paseo);
  // Assert: held as fails-on-base, no failed round, and the verdict cleared so a retry runs QA again
  const state = fields(stateFile);
  assert.equal(state.hold, "stuck");
  assert.equal(state.stuck_reason, "fails-on-base");
  assert.equal(state.failed_rounds, undefined);
  assert.doesNotMatch(readFileSync(join(worktree, ".harness", "state.md"), "utf8"), /test-failed/);
  // A check that passes on base is the story's: that is a normal failed round.
  assert.equal(failsOnBase('e2e/a.spec.ts fails base: fail\ne2e/b.spec.ts fails base: pass'), false);
  assert.equal(failsOnBase("e2e/a.spec.ts fails"), false);
});

const S24_SUBJECT = "Count a local commit as progress in the stall detector";
const S24_A = "- e2e/a.spec.ts times out base: fail";
const S24_B = "- e2e/b.spec.ts times out base: fail";

function testFailed(status: string) {
  const f = factory({ kind: "ship", phase: "test", state: "agent: qa1", proof: "build-done\n", story: "id: s1\nstep: implement\nround: 1" });
  put(join(f.worktree, ".harness", "state.md"), `# S\n\n## Status\n${status}\n`);
  return f;
}

test("the real S24 status, a commit subject then two base: fail bullets, is held as fails-on-base and stuck.md names both", async () => {
  // Arrange
  const { root, dir, stateFile } = testFailed(`test-failed\n${S24_SUBJECT}\n${S24_A}\n${S24_B}`);
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } });
  // Act
  await runFactoryTick(root, paseo);
  // Assert
  const state = fields(stateFile);
  assert.equal(state.stuck_reason, "fails-on-base");
  assert.equal(state.failed_rounds, undefined);
  const stuck = readFileSync(join(dir, "stuck.md"), "utf8");
  assert.ok(stuck.includes(S24_A) && stuck.includes(S24_B), stuck);
});

test("with one check passing on base the round is spent, and the failing list holds both bullets and no commit subject", async () => {
  // Arrange
  const passing = "- e2e/b.spec.ts times out base: pass";
  const { root, dir, stateFile, storyFile } = testFailed(`test-failed\n${S24_SUBJECT}\n${S24_A}\n${passing}`);
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } });
  // Act
  await runFactoryTick(root, paseo);
  // Assert
  assert.equal(fields(stateFile).failed_rounds, "1");
  const last = readFileSync(join(dir, "fail-last.txt"), "utf8");
  const failing = String(fields(storyFile).failing);
  for (const text of [last, failing]) {
    assert.ok(text.includes("e2e/a.spec.ts") && text.includes("e2e/b.spec.ts"), text);
    assert.doesNotMatch(text, /stall detector/);
  }
});

test("a test-failed status with only prose is no hold, spends the round and keeps the raw prose as the failing text", async () => {
  // Arrange
  const { root, stateFile, storyFile } = testFailed("test-failed\nThe QA seat could not run the suite.");
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } });
  // Act
  await runFactoryTick(root, paseo);
  // Assert
  const state = fields(stateFile);
  assert.equal(state.hold, undefined);
  assert.equal(state.failed_rounds, "1");
  assert.match(String(fields(storyFile).failing), /The QA seat could not run the suite\./);
});

// Stamp a facts file the way a capture script does, through the shipped helper's command line.
const HELPER = join(process.cwd(), "skills", "implement", "rea-capture", "scripts", "write-facts.mjs");
function stamp(packDir: string, file: string, data: unknown) {
  const run = spawnSync(process.execPath, [HELPER, packDir, file, "capture-settings.mjs"], { input: JSON.stringify(data), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}
// Write the exported bundle through the helper, the way the scout is told to.
const stampBundle = (packDir: string) => stamp(packDir, "rea-evidence-bundle.json", JSON.parse(readFileSync(join(packDir, "rea-evidence-bundle.json"), "utf8")));

test("capture stamps: off by default, so a pack with no manifest passes as before", () => {
  const dir = pack();
  assert.equal(checkReaEvidencePack({ packDir: dir }).ok, true);
  assert.equal(existsSync(join(dir, "capture-manifest.json")), false);
});

test("capture stamps: the helper writes the file and a manifest entry, and a stamped pack passes", () => {
  const dir = pack();
  const out = stamp(dir, "settings-after.json", { settings: { _cssId: "rib158-anchor" } });
  assert.match(out, /^settings-after\.json [0-9a-f]{64}$/);
  assert.match(checkReaEvidencePack({ packDir: dir }).reasons.join("\n"), /rea-evidence-bundle\.json has no stamp in capture-manifest\.json, so its ev_\* ids do not count/);
  stampBundle(dir);
  const manifest = JSON.parse(readFileSync(join(dir, "capture-manifest.json"), "utf8")) as { file: string; sha256: string; script: string; written_at: string }[];
  assert.equal(manifest.length, 2);
  assert.equal(manifest[0]!.file, "settings-after.json");
  assert.equal(manifest[0]!.script, "capture-settings.mjs");
  assert.ok(Date.parse(manifest[0]!.written_at));
  assert.equal(checkReaEvidencePack({ packDir: dir }).ok, true, "the manifest's presence turns the check on, and the stamp matches");
  stamp(dir, "settings-after.json", { settings: { _cssId: "again" } });
  assert.equal(JSON.parse(readFileSync(join(dir, "capture-manifest.json"), "utf8")).length, 2, "a re-capture replaces the stamp");
  assert.equal(checkReaEvidencePack({ packDir: dir }).ok, true);
});

test("capture stamps: a hand edit after capture, or a typed file, fails and is named", () => {
  const edited = pack();
  stamp(edited, "settings-after.json", { settings: { _cssId: "captured" } });
  stampBundle(edited);
  writeFileSync(join(edited, "settings-after.json"), JSON.stringify({ settings: { _cssId: "typed-by-hand" } }));
  writeFileSync(join(edited, "rea-evidence-bundle.json"), JSON.stringify({ records: [{ evidence_id: EV }, { evidence_id: EV2 }, { evidence_id: `ev_${"e".repeat(64)}` }] }));
  const reasons = checkReaEvidencePack({ packDir: edited }).reasons.join("\n");
  assert.match(reasons, /settings-after\.json no longer matches its stamp in capture-manifest\.json \(edited after capture\)/);
  assert.match(reasons, /rea-evidence-bundle\.json no longer matches its stamp in capture-manifest\.json \(edited after export\)/);

  // Stamps required by the mission (captureStamps) even with no manifest at all.
  const typed = pack();
  const typedReasons = checkReaEvidencePack({ packDir: typed, captureStamps: true }).reasons;
  assert.equal(typedReasons.length, 2);
  assert.match(typedReasons[0]!, /settings-after\.json has no stamp in capture-manifest\.json, so it was typed, not captured/);
  assert.match(typedReasons[1]!, /rea-evidence-bundle\.json has no stamp/);

  // A manifest that stamps some other file leaves the cited one unstamped.
  const other = pack();
  stamp(other, "other-facts.json", { x: 1 });
  assert.match(checkReaEvidencePack({ packDir: other }).reasons.join("\n"), /settings-after\.json has no stamp/);
});

test("capture stamps: pack bookkeeping files need no stamp, but the bundle does even when the contract does not name it", () => {
  const dir = pack({ contractText: contract({ extra: "Bookkeeping: `unknowns.json`, `capture-viewports.json`, `capture-manifest.json`." }) });
  stamp(dir, "settings-after.json", { settings: { _cssId: "x" } });
  assert.deepEqual(checkReaEvidencePack({ packDir: dir }).reasons.map((reason) => reason.split(" ")[0]), ["rea-evidence-bundle.json"]);
  stampBundle(dir);
  assert.equal(checkReaEvidencePack({ packDir: dir }).ok, true);
});

// ---- No ran or pass stamp without a real tool record: what the Navigation, Typography, Spacing and Borders reviews sent back. ----

const reasonsOf = (dir: string) => checkReaEvidencePack({ packDir: dir }).reasons.join("\n");

test("tool records: a tool written as run needs its record in the bundle, of that tool, and no error", () => {
  // Borders: the CLI was missing, yet the facts said the correlate ran.
  const missingCli = pack();
  put(join(missingCli, "correlate-static-runtime.json"), JSON.stringify({ tool: "correlate_static_and_runtime", invoked: true, status: "rejected", record_evidence_id: null }));
  assert.match(reasonsOf(missingCli), /correlate-static-runtime\.json \(correlate_static_and_runtime\) says the tool ran \(invoked: true\) but names no record of the run/);

  const withError = pack();
  put(join(withError, "correlate-static-runtime.json"), JSON.stringify({ tool: "correlate_static_and_runtime", invoked: true, record_evidence_id: EV, error: "COMMAND_NOT_FOUND" }));
  assert.match(reasonsOf(withError), /says the tool ran \(invoked: true\) but records its error in error; a step that errored did not run/);

  // Navigation: the cited record was some other tool's (a record_unknown), not a correlate run.
  const wrongRecord = pack();
  put(join(wrongRecord, "rea-evidence-bundle.json"), JSON.stringify({ records: [{ evidence_id: EV, operation: "record_unknown" }, { evidence_id: EV2 }] }));
  put(join(wrongRecord, "correlate-static-runtime.json"), JSON.stringify({ tool: "correlate-static-and-runtime", invoked: true, record_evidence_id: EV }));
  assert.match(reasonsOf(wrongRecord), new RegExp(`says correlate-static-and-runtime ran, but its record ${EV} is a record_unknown record`));

  const honest = pack();
  put(join(honest, "rea-evidence-bundle.json"), JSON.stringify({ records: [{ evidence_id: EV, operation: "correlate_static_and_runtime" }, { evidence_id: EV2 }] }));
  put(join(honest, "correlate-static-runtime.json"), JSON.stringify({ tool: "correlate-static-and-runtime", invoked: true, record_evidence_id: EV }));
  put(join(honest, "stability-recapture.json"), JSON.stringify({ tool: "compare_web_captures", invoked: false, overall_status: "unknown", evidence_id: null, compare_error: "exit 1" }));
  assert.equal(checkReaEvidencePack({ packDir: honest }).ok, true, reasonsOf(honest));
});

test("tool records: a result status needs a record and no error; placeholder ids fail", () => {
  // Typography: the compare errored, yet the facts said the DOM was unchanged, with a made-up id.
  const unchanged = pack();
  put(join(unchanged, "stability-recapture.json"), JSON.stringify({ dom_structure_status: "unchanged", evidence_id: "ev_pending_stability" }));
  const reasons = reasonsOf(unchanged);
  assert.match(reasons, /stability-recapture\.json reports dom_structure_status: unchanged but its evidence_id \("ev_pending_stability"\) is not a record/);
  assert.match(reasons, /placeholder evidence id ev_pending_stability \(stability-recapture\.json\)/);

  const errored = pack();
  put(join(errored, "logs", "stability.json"), JSON.stringify({ status: "unchanged", compare_error: "Unknown flag: --mode" }));
  assert.match(reasonsOf(errored), /logs\/stability\.json reports status: unchanged but records the tool's error in compare_error/);

  const inContract = pack({ contractText: contract({ extra: "Stability: `ev_pending_front_b`." }) });
  assert.match(reasonsOf(inContract), /placeholder evidence id ev_pending_front_b \(contract\)/);
});

test("tool records: a pass row cannot rest on a file that records no capture, and D1 needs C1's editor capture", () => {
  const deferred = pack({ contractText: contract({ b1: `pass | builder panel \`${EV2}\`, \`border-panel-facts.json\`` }) });
  put(join(deferred, "border-panel-facts.json"), JSON.stringify({ status: "deferred", panel_controls: { width: null } }));
  assert.match(reasonsOf(deferred), /sign-off B1 is marked pass but rests on border-panel-facts\.json, which records status: deferred/);

  const blocked = pack({ contractText: contract({ b1: `pass | builder \`${EV2}\`, \`builder-access.json\`` }) });
  put(join(blocked, "builder-access.json"), JSON.stringify({ landed_url: "http://localhost:8888/", blocked: true }));
  assert.match(reasonsOf(blocked), /rests on builder-access\.json, which records blocked: true/);

  // Borders: D1 marked pass from the front witness while the editor capture (C1) was still unknown.
  const d1 = pack({
    contractText: contract()
      .replace(`| C1 editor shows slice | pass | \`${EV}\` |`, `| C1 editor shows slice | unknown | \`${UNK}\` |`)
      .replace(`| D1 static vs runtime | unknown | \`${UNK}\` |`, `| D1 meta text vs visible | pass | front witness \`${EV}\` |`),
  });
  assert.match(reasonsOf(d1), /sign-off D1 is marked pass but C1 \(the VF-REF-EDITOR capture\) is unknown/);

  const both = pack({ contractText: contract().replace(`| D1 static vs runtime | unknown | \`${UNK}\` |`, `| D1 meta text vs visible | pass | \`${EV}\` |`) });
  assert.doesNotMatch(reasonsOf(both), /sign-off D1/, "D1 may pass once C1 has the editor capture");
});

test("tool records: the scout builder is told to write only what a tool did", () => {
  const scout = { mission: "quickpress-rea", id: "rib-143-borders-scout", state: { kind: "scout" } } as FactorySlice;
  const scoutFix = { mission: "quickpress-rea", id: "rib-143-borders-scout-fix", state: { kind: "scout-fix" } } as FactorySlice;
  assert.ok(quickpressSeatLines(scout, "builder").includes(TOOL_RECORD_LINE));
  assert.ok(quickpressSeatLines(scoutFix, "builder").includes(TOOL_RECORD_LINE));
  assert.ok(!quickpressSeatLines(scout, "reviewer").includes(TOOL_RECORD_LINE));
  assert.match(TOOL_RECORD_LINE, /invoked: false/);
  assert.match(TOOL_RECORD_LINE, /D1/);
  assert.match(CAPTURE_STAMP_LINE, /rea-evidence-bundle\.json/);
});

test("capture stamps: the mission's capture_stamps: on enforces them; the mission without it does not", () => {
  const dir = pack();
  const on = factory({ missionMeta: "round_cap: 3\ncapture_stamps: on", state: `evidence: ${dir}` });
  assert.match(checkSliceReaPack(on.root, on.mission, "s1", on.worktree).reasons.join("\n"), /settings-after\.json has no stamp/);
  const off = factory({ state: `evidence: ${dir}` });
  assert.equal(checkSliceReaPack(off.root, off.mission, "s1", off.worktree).ok, true);
});

test("capture stamps: the scout builder is told to use the helper and the reviewer to treat unstamped files as typed", async () => {
  const { paseo, created } = ports();
  const { root } = factory({ story: "id: s1" });
  await runFactoryTick(root, paseo);
  assert.ok(created[0]!.prompt.includes(CAPTURE_STAMP_LINE));
  assert.match(CAPTURE_STAMP_LINE, /write-facts\.mjs/);
  assert.match(REVIEW_STAMP_LINE, /typed or edited by hand, not captured/);
  const scout = { id: "s1", mission: "quickpress-rea", state: { kind: "scout" } } as FactorySlice;
  assert.ok(quickpressSeatLines(scout, "reviewer").includes(REVIEW_STAMP_LINE));
  assert.ok(!quickpressSeatLines(scout, "builder").includes(REVIEW_STAMP_LINE));
});

// ---- The pack guard: a background script runs the guard command twice; the tick only reads its result. ----

// The script's core, with a fake command runner: records each run's PACK_EVIDENCE_DIR; `answer` gives the outcome by run number.
function fakeRunner(answer: (n: number) => number | Error | "timeout") {
  const runs: { dir: string; exists: boolean; empty: boolean }[] = [];
  const run = async (_command: string, _cwd: string, _timeout: number, env: Record<string, string>) => {
    const dir = env.PACK_EVIDENCE_DIR ?? "";
    runs.push({ dir, exists: existsSync(dir), empty: existsSync(dir) && readdirSync(dir).length === 0 });
    const result = answer(runs.length);
    if (result instanceof Error) throw result;
    if (result === "timeout") return { code: 1, output: "", timedOut: true };
    return { code: result, output: "vitest output" };
  };
  return { run, runs };
}
const snapshot = (dir: string) => readdirSync(dir).sort().filter((name) => name !== "screenshots").map((name) => `${name}:${readFileSync(join(dir, name), "utf8")}`);
const { runPackGuard, runJob } = loadPackGuardProgram(createRequire(join(process.cwd(), "package.json")));
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-tmp-"));
  roots.push(dir);
  return dir;
};

test("pack guard script: passes on the real pack, fails on an empty directory, leaves the real evidence alone and removes its temp dir", async () => {
  const dir = pack();
  const before = snapshot(dir);
  const tmp = scratch();
  const { run, runs } = fakeRunner((n) => (n === 1 ? 0 : 1));
  const outcome = await runPackGuard({ command: "yarn vitest run guard.spec.ts", cwd: dir, real: dir, timeoutMs: 1000, run, tmp });
  assert.equal(outcome.ok, true);
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.dir, dir, "run 1 is given the real pack");
  assert.equal(runs[0]!.empty, false);
  assert.notEqual(runs[1]!.dir, dir);
  assert.ok(runs[1]!.exists && runs[1]!.empty, "run 2 is given an existing empty temp directory");
  assert.equal(existsSync(runs[1]!.dir), false, "removed afterwards");
  assert.deepEqual(readdirSync(tmp), [], "nothing left in the temp area");
  assert.deepEqual(snapshot(dir), before, "the real evidence is unchanged");
});

test("pack guard script: each way the guard can be wrong is a named problem", async () => {
  const dir = pack();
  const tmp = scratch();
  const base = { command: "guard", cwd: dir, real: dir, timeoutMs: 5 * 60_000, tmp };
  const still = await runPackGuard({ ...base, run: fakeRunner(() => 0).run });
  assert.equal(still.ok, false);
  assert.match(still.problems.join("\n"), /pack guard still passes with the evidence removed, so it does not test the evidence/);
  assert.match(still.problems.join("\n"), /read the evidence directory from PACK_EVIDENCE_DIR when it is set/);
  const present = fakeRunner(() => 1);
  const failing = await runPackGuard({ ...base, run: present.run });
  assert.match(failing.problems.join("\n"), /pack guard fails with the evidence present/);
  assert.match(failing.problems.join("\n"), /vitest output/);
  assert.equal(present.runs.length, 1, "one run only");
  assert.match((await runPackGuard({ ...base, run: fakeRunner((n) => (n === 1 ? 0 : "timeout")).run })).problems.join("\n"), /did not finish in 5 minutes with an empty evidence directory/);
  assert.match((await runPackGuard({ ...base, run: fakeRunner(() => "timeout").run })).problems.join("\n"), /did not finish in 5 minutes with the evidence present/);
  assert.deepEqual(readdirSync(tmp), [], "the temp dir is gone after every case");
});

test("pack guard script: a runner that throws still removes the temp dir; runJob writes running then done", async () => {
  const dir = pack();
  const tmp = scratch();
  const boom = fakeRunner((n) => (n === 2 ? new Error("runner blew up") : 0));
  await assert.rejects(runPackGuard({ command: "guard", cwd: dir, real: dir, timeoutMs: 1000, run: boom.run, tmp }), /runner blew up/);
  assert.deepEqual(readdirSync(tmp), []);

  const folder = scratch();
  const seen: unknown[] = [];
  const watcher = async (_c: string, _w: string, _t: number, env: Record<string, string>) => {
    if (seen.length === 0) seen.push(JSON.parse(readFileSync(join(folder, "logs", "pack-guard.json"), "utf8")));
    return { code: env.PACK_EVIDENCE_DIR === dir ? 0 : 1, output: "" };
  };
  const outcome = await runJob({ command: "guard", cwd: dir, real: dir, sliceDir: folder, head: "h1", timeoutMs: 1000 }, watcher);
  assert.equal(outcome.ok, true);
  assert.equal((seen[0] as { status: string }).status, "running", "running is on disk before the runs start");
  const done = JSON.parse(readFileSync(join(folder, "logs", "pack-guard.json"), "utf8"));
  assert.equal(done.status, "done");
  assert.equal(done.ok, true);
  assert.equal(done.head, "h1");
  assert.equal(done.command, "guard");
  assert.ok(done.pid && done.started_at && done.finished_at);
  assert.deepEqual(readdirSync(join(folder, "logs")), ["pack-guard.json"], "no temp files left by the atomic write");
});

test("pack guard script: the real program, started the way the tick starts it, writes its result file", () => {
  const dir = pack();
  const folder = scratch();
  const guard = join(scratch(), "guard.cjs");
  writeFileSync(guard, 'process.exit(require("node:fs").existsSync(require("node:path").join(process.env.PACK_EVIDENCE_DIR, "contract.md")) ? 0 : 1);');
  const job: GuardJob = { command: `"${process.execPath}" "${guard}"`, cwd: process.cwd(), real: dir, sliceDir: folder, head: "h1", timeoutMs: 30_000 };
  const run = spawnSync(process.execPath, ["-e", PACK_GUARD_RUNNER, JSON.stringify(job)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const done = JSON.parse(readFileSync(join(folder, "logs", "pack-guard.json"), "utf8"));
  assert.equal(done.status, "done");
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.head, "h1");
});

// The tick side, with a fake spawner and a fake pid table.
function guardPorts() {
  const spawned: { job: GuardJob; log: string }[] = [];
  const live = new Set<number>();
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const ports: PackGuardPorts = {
    spawn(job, log) {
      spawned.push({ job, log });
      live.add(1000 + spawned.length);
      return 1000 + spawned.length;
    },
    alive: (pid) => live.has(pid),
    now: () => clock,
  };
  return { ports, spawned, live, advance: (ms: number) => {
    clock += ms;
  } };
}
const resultFile = (f: { dir: string }) => join(f.dir, "logs", "pack-guard.json");
const readResultFile = (f: { dir: string }) => JSON.parse(readFileSync(resultFile(f), "utf8")) as Record<string, unknown>;
const testDone = (f: ReturnType<typeof factory>) => put(join(f.worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-done\n");
function guardFactory(extra = "", dir = pack(), meta = "round_cap: 3") {
  const f = factory({ missionMeta: meta, state: `evidence: ${dir}\npack_guard: yarn vitest run guard.spec.ts\nagent: qa1\nhead: h1${extra}`, phase: "test", proof: "build-done\n", story: "id: s1\nstep: rea-scout" });
  testDone(f);
  return { f, dir };
}
const qaIdle = { qa1: { status: "idle", attentionReason: "finished" } };

test("pack guard tick: the first tick spawns the script and waits; a running one is waited on without spawning again", async () => {
  const { f, dir } = guardFactory();
  const g = guardPorts();
  const { paseo } = ports(qaIdle, { packGuard: g.ports });
  const first = await runFactoryTick(f.root, paseo);
  assert.deepEqual(first, { kind: "waiting", slice: "s1", why: "pack guard running" });
  assert.equal(g.spawned.length, 1);
  assert.equal(g.spawned[0]!.job.command, "yarn vitest run guard.spec.ts");
  assert.equal(g.spawned[0]!.job.real, dir);
  assert.equal(g.spawned[0]!.job.head, "h1");
  assert.equal(g.spawned[0]!.log, join(f.dir, "logs", "pack-guard.log"));
  assert.equal(readResultFile(f).status, "running");
  assert.equal(fields(f.stateFile).phase, "test", "still in test, nothing spent");
  g.advance(60_000);
  const again = await runFactoryTick(f.root, paseo);
  assert.equal((again as { why: string }).why, "pack guard running");
  assert.equal(g.spawned.length, 1, "not spawned again");
});

test("pack guard tick: a done result that is ok goes to review, one with problems goes back to the builder", async () => {
  const ok = guardFactory();
  const g = guardPorts();
  put(resultFile(ok.f), JSON.stringify({ head: "h1", command: "yarn vitest run guard.spec.ts", status: "done", ok: true, problems: [] }));
  const { paseo } = ports(qaIdle, { packGuard: g.ports });
  assert.deepEqual(await runFactoryTick(ok.f.root, paseo), { kind: "advanced", slice: "s1", phase: "review" });
  assert.equal(g.spawned.length, 0);

  const bad = guardFactory();
  put(resultFile(bad.f), JSON.stringify({ head: "h1", command: "yarn vitest run guard.spec.ts", status: "done", ok: false, problems: ["pack guard still passes with the evidence removed, so it does not test the evidence (`x`); read the evidence directory from PACK_EVIDENCE_DIR when it is set"] }));
  assert.deepEqual(await runFactoryTick(bad.f.root, paseo), { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(fields(bad.f.stateFile).failed_rounds, "1");
  assert.match(readFileSync(join(bad.f.dir, "fix-list.md"), "utf8"), /pack guard still passes with the evidence removed/);
  assert.equal(existsSync(resultFile(bad.f)), false, "the result is consumed, so the next test-done runs the guard again");
});

test("pack guard tick: a result for an old head or another command is ignored and a new run spawns", async () => {
  const { f } = guardFactory();
  const g = guardPorts();
  put(resultFile(f), JSON.stringify({ head: "h0", command: "yarn vitest run guard.spec.ts", status: "done", ok: true, problems: [] }));
  const { paseo } = ports(qaIdle, { packGuard: g.ports });
  assert.equal(((await runFactoryTick(f.root, paseo)) as { why: string }).why, "pack guard running");
  assert.equal(g.spawned.length, 1, "the old head's ok is not trusted");
  assert.equal(readResultFile(f).head, "h1");
  const other = guardFactory();
  put(resultFile(other.f), JSON.stringify({ head: "h1", command: "some other command", status: "done", ok: true, problems: [] }));
  await runFactoryTick(other.f.root, paseo);
  assert.equal(g.spawned.length, 2);
});

test("pack guard tick: a done result is kept for its head, command and evidence; changed evidence or a new head runs again", async () => {
  const { f, dir } = guardFactory();
  const g = guardPorts();
  const slice = { id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } } as unknown as FactorySlice;
  const gate = (head = "h1") => packGuardGate(f.root, slice, "", head, g.ports, 1000);
  assert.deepEqual(await gate(), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 1);
  const evidence = g.spawned[0]!.job.evidence;
  assert.equal(evidence, evidenceFingerprint(dir));
  assert.equal(readResultFile(f).evidence, evidence);
  // The script finishes: same head, command and evidence read the kept result, with no new run.
  put(resultFile(f), JSON.stringify({ head: "h1", command: "yarn vitest run guard.spec.ts", evidence, status: "done", ok: true, problems: [] }));
  assert.deepEqual(await gate(), { problems: [] });
  assert.deepEqual(await gate(), { problems: [] }, "read again, not consumed");
  assert.equal(g.spawned.length, 1);
  assert.ok(existsSync(resultFile(f)));
  // A builder fix rewrites the evidence on the same head: it runs again.
  put(join(dir, "settings-after.json"), JSON.stringify({ settings: { _cssId: "fixed-and-longer" } }));
  assert.notEqual(evidenceFingerprint(dir), evidence);
  assert.deepEqual(await gate(), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 2);
  // A new head runs again too.
  put(resultFile(f), JSON.stringify({ head: "h1", command: "yarn vitest run guard.spec.ts", evidence: evidenceFingerprint(dir), status: "done", ok: true, problems: [] }));
  assert.deepEqual(await gate("h2"), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 3);
});

test("pack guard script: the evidence fingerprint is written into the result", async () => {
  const program = loadPackGuardProgram(createRequire(import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), "guard-slice-"));
  roots.push(folder);
  await program.runJob({ command: "x", cwd: folder, real: folder, sliceDir: folder, head: "h1", timeoutMs: 1000, evidence: "fp1" }, async () => ({ code: 0, output: "" }));
  assert.equal(JSON.parse(readFileSync(join(folder, "logs", "pack-guard.json"), "utf8")).evidence, "fp1");
});

test("pack guard tick: a dead pid or a stale start is respawned, then capped with a problem", async () => {
  const { f, dir } = guardFactory();
  const g = guardPorts();
  const gate = () => packGuardGate(f.root, { id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } } as unknown as FactorySlice, "", "h1", g.ports, 1000);
  assert.deepEqual(await gate(), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 1);
  g.live.clear(); // the script died
  assert.deepEqual(await gate(), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 2, "dead pid: respawned");
  g.advance(2 * 1000 + 60_000 + 1); // hung: started longer ago than 2x timeout plus the margin
  assert.deepEqual(await gate(), { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 3, "stale: respawned");
  g.live.clear();
  const capped = await gate();
  assert.match(("problems" in capped ? capped.problems : []).join("\n"), /pack guard did not finish/);
  assert.equal(g.spawned.length, 3, "capped at three runs per head");
  assert.deepEqual(await gate(), capped, "and it stays a problem on this head");
  // A new head starts over.
  const next = await packGuardGate(f.root, { id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } } as unknown as FactorySlice, "", "h2", g.ports, 1000);
  assert.deepEqual(next, { waiting: "pack guard running" });
  assert.equal(g.spawned.length, 4);
  assert.ok(existsSync(dir));
});

test("pack guard tick: no pack_guard skips the check; pack_guard_required, off and a missing evidence dir", async () => {
  const dir = pack();
  const g = guardPorts();
  const slice = (f: ReturnType<typeof factory>) => ({ id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } }) as unknown as FactorySlice;
  const none = factory({ state: `evidence: ${dir}` });
  assert.deepEqual(await packGuardGate(none.root, slice(none), "", "h1", g.ports), { problems: [] });
  const required = factory({ missionMeta: "round_cap: 3\npack_guard_required: on", state: `evidence: ${dir}` });
  assert.match(JSON.stringify(await packGuardGate(required.root, slice(required), "", "h1", g.ports)), /name your pack guard command/);
  const off = factory({ missionMeta: "round_cap: 3\npack_guard_required: on", state: `evidence: ${dir}\npack_guard: off` });
  assert.deepEqual(await packGuardGate(off.root, slice(off), "", "h1", g.ports), { problems: [] });
  const missing = factory({ state: `evidence: ${join(dir, "nope")}\npack_guard: guard` });
  assert.deepEqual(await packGuardGate(missing.root, slice(missing), "", "h1", g.ports), { problems: [] });
  assert.equal(g.spawned.length, 0, "nothing spawned");
});

test("pack guard: the evidence path comes from the mission", async () => {
  const g = guardPorts(), run = (f: ReturnType<typeof factory>) => packGuardGate(f.root, { id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } } as unknown as FactorySlice, "T-1", "h1", g.ports);
  const rea = factory({ state: "pack_guard: guard" }), named = join(rea.worktree, DEFAULT_REA_EVIDENCE_REL, "T-1"); // a registered mission guards its hook's folder
  put(join(named, "a.txt"), "x"); await run(rea);
  assert.match(JSON.stringify(await run(factory({ mission: "other", state: "pack_guard: guard" }))), /no evidence path known/);
  assert.match(JSON.stringify(await packGuardGate(rea.root, { id: "s1", mission: rea.mission, state: { worktree: rea.worktree, jira: "" } } as unknown as FactorySlice, "", "h1", g.ports)), /no evidence path known/); // the hook with no ticket
  const dir = pack(); await run(factory({ mission: "other", state: `pack_guard: guard\nevidence: ${dir}` })); // `evidence:` still runs the guard
  assert.deepEqual(g.spawned.map((x) => x.job.real), [named, dir], "the registered mission's folder and the evidence: dir run; the mission with no folder and the empty ticket do not");
});

test("pack guard: the builder is told to read PACK_EVIDENCE_DIR", () => {
  assert.match(PACK_GUARD_LINE, /process\.env\.PACK_EVIDENCE_DIR/);
  assert.match(PACK_GUARD_LINE, /pack_guard: <command>/);
  assert.doesNotMatch(PACK_GUARD_LINE, /moved aside/);
});
