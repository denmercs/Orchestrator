import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FALLBACK_AGENT_CONFIG } from "../shared/agent-runner";
import { DEFAULT_PHASES } from "../shared/pipeline";
import { type FactorySlice, parseSliceState } from "../shared/factory";
import { sliceDir } from "./factory-layout";
import { packGuardProblems } from "./factory-pack-guard";
import { httpProbe, preflightFailText, preflightProblems } from "./factory-preflight";
import { buildDoneCount, buildDoneSignal, deltaReviewLines, DIAGNOSIS_LINE } from "./factory-phases";
import { diagnosisCount, failingChecks, failsOnBase, noteFailedRound, roundCapGate, sameChecks } from "./factory-stuck-cap";
import { runFactoryTick, type TickPaseo } from "./factory-tick";
import { frontmatter, writeFrontmatter } from "./harness-layout";
import { checkReaEvidencePack, consistencyProblems } from "./quickpress-rea-pack-check";
import { FORMAT_LINE, PACK_GUARD_LINE, PACK_RULES_LINE, isReaScout } from "./quickpress-rea-factory";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string | Buffer) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

const EV = "ev_" + "a".repeat(64);
const EV2 = "ev_" + "b".repeat(64);
const UNK = "unk_" + "c".repeat(64);
const UNK_STRAY = "unk_" + "d".repeat(64);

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

// The pack guard check: the slice's `pack_guard:` command passes on the real pack and fails on an empty evidence directory.
const guardSlice = (f: ReturnType<typeof factory>) => ({ id: "s1", mission: f.mission, state: { worktree: f.worktree, jira: "" } }) as unknown as FactorySlice;

// A fake runner: records each run's PACK_EVIDENCE_DIR and whether it exists and is empty; `answer` gives the exit code by run.
function guardRunner(answer: (dir: string, run: number) => number | Error | "timeout") {
  const runs: { dir: string; exists: boolean; empty: boolean }[] = [];
  const run = async (_command: string, _cwd: string, _timeout: number, env: Record<string, string>) => {
    const dir = env.PACK_EVIDENCE_DIR ?? "";
    runs.push({ dir, exists: existsSync(dir), empty: existsSync(dir) && readdirSync(dir).length === 0 });
    const result = answer(dir, runs.length);
    if (result instanceof Error) throw result;
    if (result === "timeout") return { code: 1, output: "", timedOut: true };
    return { code: result, output: "vitest output" };
  };
  return { run, runs };
}

// The fake guard spec: reads the evidence directory it is given and passes only when it holds the contract.
const reads = (dir: string) => (existsSync(join(dir, "contract.md")) ? 0 : 1);
const snapshot = (dir: string) => readdirSync(dir).sort().filter((name) => name !== "screenshots").map((name) => `${name}:${readFileSync(join(dir, name), "utf8")}`);

test("pack guard: passes on the real pack and fails on an empty directory is ok; real evidence is untouched", async () => {
  const dir = pack();
  const before = snapshot(dir);
  const f = factory({ state: `evidence: ${dir}\npack_guard: yarn vitest run guard.spec.ts` });
  const { run, runs } = guardRunner(reads);
  assert.deepEqual(await packGuardProblems(f.root, guardSlice(f), "", run), []);
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.dir, dir, "run 1 is given the real pack");
  assert.equal(runs[0]!.empty, false);
  assert.notEqual(runs[1]!.dir, dir, "run 2 is given another directory");
  assert.ok(runs[1]!.exists && runs[1]!.empty, "an existing empty temp directory");
  assert.equal(existsSync(runs[1]!.dir), false, "the temp directory is removed after the run");
  assert.deepEqual(snapshot(dir), before, "the real evidence is unchanged");
});

test("pack guard: still passing on the empty directory sends the slice back to its builder", async () => {
  const dir = pack();
  const before = snapshot(dir);
  const f = factory({ state: `evidence: ${dir}\npack_guard: guard\nagent: qa1`, phase: "test", proof: "build-done\n", story: "id: s1\nstep: rea-scout" });
  put(join(f.worktree, ".harness", "state.md"), "# S\n\n## Status\ntest-done\n");
  const { run, runs } = guardRunner(() => 0);
  const { paseo } = ports({ qa1: { status: "idle", attentionReason: "finished" } }, { packGuard: run });
  const back = await runFactoryTick(f.root, paseo);
  assert.deepEqual(back, { kind: "advanced", slice: "s1", phase: "build" });
  assert.equal(fields(f.stateFile).phase, "build");
  assert.equal(fields(f.stateFile).failed_rounds, "1", "a round is spent on the pack, no review");
  const fix = readFileSync(join(f.dir, "fix-list.md"), "utf8");
  assert.match(fix, /pack guard still passes with the evidence removed, so it does not test the evidence/);
  assert.match(fix, /read the evidence directory from PACK_EVIDENCE_DIR when it is set/);
  assert.equal(existsSync(runs[1]!.dir), false);
  assert.deepEqual(snapshot(dir), before);
});

test("pack guard: failing with the evidence present is reported after one run", async () => {
  const dir = pack();
  const f = factory({ state: `evidence: ${dir}\npack_guard: guard` });
  const { run, runs } = guardRunner(() => 1);
  const problems = await packGuardProblems(f.root, guardSlice(f), "", run);
  assert.match(problems.join("\n"), /pack guard fails with the evidence present/);
  assert.match(problems.join("\n"), /vitest output/);
  assert.equal(runs.length, 1);
});

test("pack guard: a timeout is a problem that names it, and the temp directory is gone", async () => {
  const dir = pack();
  const f = factory({ state: `evidence: ${dir}\npack_guard: guard` });
  const { run, runs } = guardRunner((_dir, n) => (n === 1 ? 0 : "timeout"));
  assert.match((await packGuardProblems(f.root, guardSlice(f), "", run, 5 * 60_000)).join("\n"), /did not finish in 5 minutes with an empty evidence directory/);
  assert.equal(existsSync(runs[1]!.dir), false);
  const first = factory({ state: `evidence: ${dir}\npack_guard: guard` });
  const slow = guardRunner(() => "timeout");
  assert.match((await packGuardProblems(first.root, guardSlice(first), "", slow.run)).join("\n"), /did not finish in 5 minutes with the evidence present/);
});

test("pack guard: a runner that throws still removes the temp directory and leaves the evidence alone", async () => {
  const dir = pack();
  const before = snapshot(dir);
  const f = factory({ state: `evidence: ${dir}\npack_guard: guard` });
  const { run, runs } = guardRunner((_dir, n) => (n === 2 ? new Error("runner blew up") : 0));
  await assert.rejects(packGuardProblems(f.root, guardSlice(f), "", run), /runner blew up/);
  assert.equal(existsSync(runs[1]!.dir), false);
  assert.deepEqual(snapshot(dir), before);
});

test("pack guard: no pack_guard skips the check, no evidence skips it, and pack_guard_required: on makes a missing one a problem", async () => {
  const dir = pack();
  const none = factory({ state: `evidence: ${dir}` });
  const { run, runs } = guardRunner(() => 0);
  assert.deepEqual(await packGuardProblems(none.root, guardSlice(none), "", run), []);
  assert.equal(runs.length, 0, "nothing ran");
  const required = factory({ missionMeta: "round_cap: 3\npack_guard_required: on", state: `evidence: ${dir}` });
  assert.match((await packGuardProblems(required.root, guardSlice(required), "", run)).join("\n"), /name your pack guard command/);
  const off = factory({ missionMeta: "round_cap: 3\npack_guard_required: on", state: `evidence: ${dir}\npack_guard: off` });
  assert.deepEqual(await packGuardProblems(off.root, guardSlice(off), "", run), []);
  const missing = factory({ state: `evidence: ${join(dir, "nope")}\npack_guard: guard` });
  assert.deepEqual(await packGuardProblems(missing.root, guardSlice(missing), "", run), []);
  assert.equal(runs.length, 0);
});

test("pack guard: the builder is told to read PACK_EVIDENCE_DIR", () => {
  assert.match(PACK_GUARD_LINE, /process\.env\.PACK_EVIDENCE_DIR/);
  assert.match(PACK_GUARD_LINE, /pack_guard: <command>/);
  assert.doesNotMatch(PACK_GUARD_LINE, /moved aside/);
});
