// size-ceiling: 1385
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { buildBoard, withLive } from "../server/control-room-board.ts";
import { dispatch } from "../server/control-actions.ts";
import { startConsoleServer } from "../server/console-server.ts";
import { parseSliceState } from "../shared/factory.ts";
import { coverageFile, coveragePage } from "../shared/coverage-page.ts";

const webDir = new URL("./", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const cleanups = [];
let browser = null;
let skipReason = null;
let repo;
const posted = [];
// Waits until the server has seen `count` posts, so a test never asserts while a later request is still in flight.
const waitForPosts = async (count) => {
  for (let i = 0; i < 100 && posted.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 50));
};

// One story per kind that matters here: S1 waits for approval, S5 is step-blocked, S9 runs but has been quiet for an hour.
function story(phase, id, fields, root = repo) {
  const dir = join(root,".harness", "initiatives", "init", "phases", phase, "stories");
  mkdirSync(dir, { recursive: true });
  const lines = Object.entries({ id, title: `Title of ${id}`, ...fields }).map(([k, v]) => `${k}: ${v}`);
  const file = join(dir, `${id}.md`);
  writeFileSync(file, `---\n${lines.join("\n")}\n---\n\nBody.\n`);
  return file;
}

before(async () => {
  repo = mkdtempSync(join(tmpdir(), "page-e2e-"));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
  story("1-first", "S1", { status: "awaiting-approval" });
  story("1-first", "S5", { status: "blocked", block_kind: "step", blocked_at: "2026-12-01T09:30:00.000Z" });
  story("1-first", "S3", { status: "pr-open", ci: "green", pr: "7" });
  const quiet = story("1-first", "S9", { status: "implementing", step: "implement", round: "2", step_started_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() });
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(quiet, hourAgo, hourAgo);
  try {
    browser = await chromium.launch();
    cleanups.push(() => browser.close());
  } catch (error) {
    skipReason = `no browser could launch (${String(error.message).split("\n")[0]})`;
  }
});

after(async () => {
  while (cleanups.length) await cleanups.pop()();
});

// A real console server over the fixture repo; every story is "implementing" to the port, so a retry is refused.
// `options.repo` swaps the fixture repo, `options.holdWindow` feeds the board, and `options.act` replaces the dispatcher.
async function serve(isConnected, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "page-e2e-state-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const port = { story: async () => ({ status: "implementing", agent: "a1", waitingOn: null }) };
  const root = options.repo ?? repo;
  const server = await startConsoleServer({
    port: 0,
    stateFile: join(dir, "control-room.json"),
    webDir,
    board: async () => { const built = buildBoard({ repos: [root], connected: isConnected, rows: [], baseCap: 10, adopted: () => false, repoUrls: { [root]: "https://github.com/o/r" }, holdWindow: options.holdWindow, autoConfirm: options.autoConfirm, ...options.boardInputs }); return options.live ? withLive(built, options.live) : built; },
    activity: options.activity,
    landed: options.landed,
    story: options.story,
    coverage: options.coverage,
    agentLog: options.agentLog,
    act: (input) => {
      posted.push(input);
      if (options.act) return options.act(input);
      return dispatch(input, { port, connected: async () => isConnected, activityFile: join(dir, "activity.jsonl") });
    },
  });
  return server;
}

// Each test's page and server go when the test ends. Kept to the end of the file, every server went on
// rebuilding its board every 2 s for its still-open page, so late tests (Coverage) ran behind dozens of idle ones.
async function open(t, isConnected, path = "", options = {}) {
  if (skipReason) { t.skip(skipReason); return null; }
  const server = await serve(isConnected, options);
  let context = null;
  t.after(async () => {
    await context?.close();
    await server.stop();
  });
  context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const origin = new URL(server.url).origin;
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(server.url + path);
  return { page, origin, requests };
}

test("the tab counts what needs you, Needs you shows first, and every request stays on 127.0.0.1", async (t) => {
  const opened = await open(t, true, "deep/link");
  if (!opened) return;
  const { page, origin, requests } = opened;

  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  assert.equal(await page.title(), "(3) Orchestrator");
  assert.ok(await page.getByText("Plan waiting").isVisible());
  assert.ok(requests.length >= 4, "page, script, style and board were requested");
  assert.deepEqual(requests.filter((u) => !u.startsWith(`${origin}/`) && !u.startsWith("data:")), []);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
});

test("g r shows Running with the quiet row marked", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("g");
  await page.keyboard.press("r");

  await page.getByRole("heading", { name: "Running" }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Needs you" }).count(), 0);
  assert.ok(await page.getByText("S9 Title of S9").isVisible());
  assert.ok(await page.getByText("quiet", { exact: true }).isVisible());
  assert.ok(await page.getByText(/started 2 h ago/).isVisible());
});

test("j and k move focus between cards; Enter posts the focused card's primary action and shows the refusal", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.keyboard.press("j");
  await page.locator("article:focus", { hasText: "S1" }).waitFor();
  await page.keyboard.press("j");
  await page.locator("article:focus", { hasText: "S3" }).waitFor();
  await page.keyboard.press("k");
  await page.locator("article:focus", { hasText: "S1" }).waitFor();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.locator("article:focus", { hasText: "S5" }).waitFor();
  const request = page.waitForRequest((r) => r.method() === "POST");
  await page.keyboard.press("Enter");

  // Assert: S5's primary action (retry) went to its own route, and the refusal is on that card.
  const sent = await request;
  assert.match(sent.url(), /\/api\/act\/retry$/);
  assert.equal(sent.postDataJSON().storyId, "S5");
  const card = page.locator("article", { hasText: "S5" });
  await card.getByText(/implementing/).waitFor();
  assert.deepEqual(posted.map((p) => `${p.action}:${p.storyId}`), ["retry:S5"]);
});

test("clicking a card button posts the same action", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  const request = page.waitForRequest((r) => r.method() === "POST");
  await page.getByRole("button", { name: "Approve plan" }).click();

  assert.match((await request).url(), /\/api\/act\/approve$/);
  assert.equal((await request).postDataJSON().storyId, "S1");
});

test("? opens the shortcut list and / focuses the search box", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("?");
  const list = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await list.waitFor();
  assert.ok(await list.getByText("Go to Running").isVisible());
  await page.keyboard.press("Escape");
  assert.equal(await list.count(), 0);

  await page.keyboard.press("/");
  assert.equal(await page.getByRole("searchbox", { name: "Search" }).evaluate((el) => el === document.activeElement), true);
});

test("not connected: the banner shows and action buttons are disabled with the reason", async (t) => {
  const opened = await open(t, false);
  if (!opened) return;
  const { page } = opened;

  await page.getByText("Not connected — open from Paseo").waitFor();

  const approve = page.getByRole("button", { name: "Approve plan" });
  assert.equal(await approve.isDisabled(), true);
  assert.equal(await approve.getAttribute("title"), "Not connected");
});

test("the ready-to-merge card has a Merge… button that asks first and an Open PR link to the PR", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  const card = page.locator("article", { hasText: "S3" });
  const link = card.getByRole("link", { name: "Open PR" });
  await link.waitFor();

  assert.equal(await link.getAttribute("href"), "https://github.com/o/r/pull/7");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await card.getByRole("button", { name: "Merge…" }).isEnabled(), true);
  assert.equal(await card.getByRole("link", { name: "Review & merge" }).count(), 0);
  assert.deepEqual(posted, []);
});

const MERGE_CONFIRM = { kind: "merge", story: { storyId: "S3", title: "Title of S3" }, pr: 7, headSha: "abc1234def5678", ci: "green" };
const CONFLICT_CONFIRM = { kind: "conflict", story: { storyId: "K1", title: "Title of K1" }, pr: 9, branch: "story/K1", base: "main" };

function conflictRepo() {
  const root = mkdtempSync(join(tmpdir(), "page-e2e-conflict-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  story("1-first", "K1", { status: "blocked", block_kind: "pr", pr: "9", blocked_at: "2026-12-01T09:00:00.000Z", blocked_reason: "PR #9 conflicts with its base: GitHub can't merge it until the branch is updated." }, root);
  return root;
}

test("Merge… shows the PR, head and CI and says it can't be undone; while the confirmed post is pending the card reads Merging… with its buttons disabled; the repost carries the head shown", async (t) => {
  // Arrange: the confirmed merge post stays pending until released.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const act = async (input) => {
    if (input.confirmed) { await gate; return OK; }
    return { ...OK, ok: false, error: "confirm", confirm: MERGE_CONFIRM };
  };
  const opened = await open(t, true, "", { act });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;
  const card = page.locator("article", { hasText: "S3" });

  // Act 1: ask to merge.
  await card.getByRole("button", { name: "Merge…" }).click();

  // Assert 1: the dialog names the PR, the head and CI, and the warning.
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.match(text, /PR #7/);
  assert.match(text, /abc1234/);
  assert.match(text, /green/);
  assert.match(text, /can't be undone from here/);

  // Act 2: confirm while the post is held back.
  await dialog.getByRole("button", { name: "Confirm" }).click();

  // Assert 2: the card shows Merging… and every button is disabled.
  await card.getByText("Merging…").waitFor();
  const buttons = card.getByRole("button");
  for (let i = 0; i < await buttons.count(); i++) assert.equal(await buttons.nth(i).isDisabled(), true);
  release();
  await page.getByText("Done.").waitFor();
  assert.deepEqual(posted.map((p) => [p.action, p.confirmed ?? false, p.headSha ?? ""].join(":")), ["merge:false:", "merge:true:abc1234def5678"]);
});

test("Fix conflicts (agent)… names the branch and base, and says an agent will push to the story branch", async (t) => {
  // Arrange
  const act = async (input) => (input.confirmed ? OK : { ...OK, ok: false, error: "confirm", confirm: CONFLICT_CONFIRM });
  const opened = await open(t, true, "", { repo: conflictRepo(), act });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  // Act
  await page.getByRole("button", { name: "Fix conflicts (agent)…" }).click();

  // Assert
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.match(text, /story[/]K1/);
  assert.match(text, /main/);
  assert.match(text, /An agent will push to the story branch[.]/);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await page.getByText("Done.").waitFor();
  assert.deepEqual(posted.map((p) => `${p.action}:${p.confirmed ?? false}`), ["fix-conflicts:false", "fix-conflicts:true"]);
});

// A repo with usage pauses: V7 and V8 have passed their reset, V9 is still waiting for its reset (a Running row).
const clock = (date) => date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ").toLowerCase();
const OK = { ok: true, error: null, state: null, agentId: "a1", undo: null, confirm: null };

function pausedRepo({ passed, ahead }) {
  const root = mkdtempSync(join(tmpdir(), "page-e2e-paused-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ago = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  for (const id of passed) story("1-first", id, { status: "implementing", step: "implement", round: "1", paused_until: ago }, root);
  for (const [id, until] of ahead) story("1-first", id, { status: "implementing", step: "implement", round: "1", paused_until: until.toISOString() }, root);
  return root;
}

const HOLD = { label: "8:00 pm to 10:00 pm", active: true };
const holdAnswer = (input) => (input.confirmed ? OK : { ...OK, ok: false, error: "confirm", confirm: { kind: "hold", message: "Inside the hold window. Resume V8 anyway?" } });

test("Resume now inside the hold window asks first: Cancel posts nothing more, Confirm reposts with confirmed and toasts", async (t) => {
  const opened = await open(t, true, "", { repo: pausedRepo({ passed: ["V8"], ahead: [] }), holdWindow: HOLD, act: async (input) => holdAnswer(input) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  // Act 1: the first post comes back as a confirm, so the dialog opens with the server's message.
  await page.getByRole("button", { name: "Resume now…" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("Inside the hold window. Resume V8 anyway?").waitFor();
  assert.deepEqual(posted.map((p) => `${p.action}:${p.storyId}:${p.confirmed ?? false}`), ["resume-paused:V8:false"]);

  // Act 2: Cancel closes it and nothing is posted again.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(posted.length, 1);

  // Act 3: ask again and Confirm; the same action goes out with confirmed: true and the toast says it was resumed.
  await page.getByRole("button", { name: "Resume now…" }).click();
  await dialog.getByRole("button", { name: "Confirm" }).click();
  const toast = page.getByRole("status").filter({ hasText: "Resumed V8." });
  await toast.waitFor();
  assert.deepEqual(posted.map((p) => `${p.action}:${p.storyId}:${p.confirmed ?? false}`), ["resume-paused:V8:false", "resume-paused:V8:false", "resume-paused:V8:true"]);
  assert.equal(await toast.getByRole("button").count(), 0, "no Undo on the toast");

  // The toast goes by itself after about 4 s.
  await toast.waitFor({ state: "detached", timeout: 7000 });
});

test("the banner's Resume now posts resume-paused once per resumable story, and a Running row says when its pause ends", async (t) => {
  const until = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const opened = await open(t, true, "", { repo: pausedRepo({ passed: ["V7", "V8"], ahead: [["V9", until]] }), act: async () => OK });
  if (!opened) return;
  const { page } = opened;
  const banner = page.getByRole("status").filter({ hasText: "Loop paused until" });
  await banner.waitFor();
  posted.length = 0;

  assert.ok((await banner.textContent()).includes(`Loop paused until ${clock(until)} (usage limit).`));
  await banner.getByRole("button", { name: "Resume now" }).click();

  await page.getByRole("status").filter({ hasText: "Resumed V7, V8." }).waitFor();
  assert.deepEqual(posted.map((p) => `${p.action}:${p.storyId}`).sort(), ["resume-paused:V7", "resume-paused:V8"]);

  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await page.getByRole("article", { name: "Running V9" }).getByText(`paused until ${clock(until)}`).waitFor();
});

test("the banner's Resume now is disabled with the reset time when no pause has passed", async (t) => {
  const until = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const opened = await open(t, true, "", { repo: pausedRepo({ passed: [], ahead: [["V9", until]] }), act: async () => OK });
  if (!opened) return;
  const { page } = opened;
  const banner = page.getByRole("status").filter({ hasText: "Loop paused until" });
  await banner.waitFor();

  const resume = banner.getByRole("button", { name: "Resume now" });
  assert.equal(await resume.isDisabled(), true);
  assert.equal(await resume.getAttribute("title"), `resets ${clock(until)}`);
});

test("the banner asks once for the whole batch inside the hold window and the toast names a refusal", async (t) => {
  const until = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const answer = (input) => {
    if (input.storyId === "V8") return { ...OK, ok: false, error: "V8 is now blocked, not paused." };
    return holdAnswer(input);
  };
  const opened = await open(t, true, "", { repo: pausedRepo({ passed: ["V7", "V8", "V6"], ahead: [["V9", until]] }), holdWindow: HOLD, act: async (input) => answer(input) });
  if (!opened) return;
  const { page } = opened;
  const banner = page.getByRole("status").filter({ hasText: "Loop paused until" });
  await banner.waitFor();
  posted.length = 0;

  await banner.getByRole("button", { name: "Resume now" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Confirm" }).click();

  await page.getByRole("status").filter({ hasText: "Resumed V6, V7; V8: V8 is now blocked, not paused." }).waitFor();
  assert.equal(posted.filter((p) => p.confirmed).length, 2, "both held stories reposted with confirmed");
  assert.equal(await page.getByRole("dialog", { name: "Confirm" }).count(), 0, "asked only once");
});

// A repo for the loop controls: initiative on, phase 1 runs S9 (S10 is ready), phase 2 is held.
function loopFixture(s9 = {}) {
  const root = mkdtempSync(join(tmpdir(), "page-e2e-loop-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  story("1-first", "S9", { status: "implementing", step: "implement", round: "1", ...s9 }, root);
  story("1-first", "S10", { status: "todo" }, root);
  story("2-next", "S11", { status: "todo" }, root);
  const base = join(root, ".harness", "initiatives", "init");
  writeFileSync(join(base, "initiative.md"), "---\nloop: on\n---\n");
  writeFileSync(join(base, "phases", "2-next", "phase.md"), "---\nphase: 2\nhold: true\n---\n");
  return root;
}
const UNDO = { ...OK, undo: { token: "tok1", expiresAt: new Date(Date.now() + 5000).toISOString() } };
const loopOptions = (extra = {}) => ({ repo: loopFixture(), boardInputs: { parallelSetting: 3, parallelOverride: 2 }, act: async () => OK, ...extra });

test("the Loop menu shows the slots and the override, and Use the Paseo setting posts n: null", async (t) => {
  const opened = await open(t, true, "", loopOptions());
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.getByRole("button", { name: "Loop", exact: true }).click();
  const menu = page.getByRole("region", { name: "Loop menu" });
  await menu.getByText("Parallel: 1 of 2 slots used · 1 ready").waitFor();
  await menu.getByText("Set here; overrides the Paseo setting (3)").waitFor();
  await menu.getByRole("button", { name: "Use the Paseo setting" }).click();

  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(posted.map((p) => [p.action, p.n, p.from]), [["set-parallel", null, 2]]);
});

test("raising parallel opens the confirm listing the stories, and Confirm reposts with confirmed", async (t) => {
  const answer = (input) => (input.confirmed ? OK : { ...OK, ok: false, error: "confirm", confirm: { kind: "parallel", message: "Raising to 3 starts 1 story.", stories: ["S10"] } });
  const opened = await open(t, true, "", loopOptions({ act: async (input) => answer(input) }));
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("button", { name: "Loop", exact: true }).click();
  posted.length = 0;

  await page.getByRole("region", { name: "Loop menu" }).getByRole("button", { name: "More parallel" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("Raising to 3 starts 1 story.").waitFor();
  await dialog.getByRole("listitem").filter({ hasText: "S10" }).waitFor();
  await dialog.getByRole("button", { name: "Confirm" }).click();

  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(posted.map((p) => [p.action, p.n, p.from, p.confirmed ?? false]), [["set-parallel", 3, 2, false], ["set-parallel", 3, 2, true]]);
});

test("the rail marks a held phase and posts Hold phase and Release phase with the folder name; the menu pauses the loop", async (t) => {
  const opened = await open(t, true, "", loopOptions());
  if (!opened) return;
  const { page } = opened;
  const rail = page.getByRole("navigation", { name: "Sections" });
  await rail.getByText("2 ⚑").waitFor();
  assert.equal(await page.getByText("Loop: running").count(), 1);
  posted.length = 0;

  await rail.getByRole("button", { name: "Hold phase" }).click();
  await rail.getByRole("button", { name: "Release phase…" }).click();
  await page.getByRole("button", { name: "Loop", exact: true }).click();
  await page.getByRole("region", { name: "Loop menu" }).getByRole("button", { name: "Pause Init" }).click();

  await waitForPosts(3);
  assert.deepEqual(posted.map((p) => [p.action, p.phase ?? p.initiative]), [["hold-phase", "1-first"], ["release-phase", "2-next"], ["pause-loop", "init"]]);
});

test("the top bar says Loop: paused when no initiative's loop is on", async (t) => {
  const repoOff = loopFixture();
  writeFileSync(join(repoOff, ".harness", "initiatives", "init", "initiative.md"), "---\nloop: off\n---\n");
  const opened = await open(t, true, "", loopOptions({ repo: repoOff }));
  if (!opened) return;

  await opened.page.getByText("Loop: paused").waitFor();
});

test("a running row's toggle posts pause-after-step", async (t) => {
  const opened = await open(t, true, "", loopOptions());
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  posted.length = 0;

  await page.getByRole("article", { name: "Running S9" }).getByRole("button", { name: "Pause after this step" }).click();

  await page.waitForFunction(() => document.querySelectorAll("[role=status]").length > 0);
  assert.deepEqual(posted.map((p) => [p.action, p.storyId, p.on]), [["pause-after-step", "S9", true]]);
});

test("a row with pauseAfterStep set says so and its toggle turns it off", async (t) => {
  const opened = await open(t, true, "", loopOptions({ repo: loopFixture({ pause_after_step: "true" }) }));
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  const row = page.getByRole("article", { name: "Running S9" });
  await row.getByText("pauses after Implement").waitFor();
  posted.length = 0;

  await row.getByRole("button", { name: "Don't pause" }).click();

  await page.waitForFunction(() => document.querySelectorAll("[role=status]").length > 0);
  assert.deepEqual(posted.map((p) => [p.action, p.on]), [["pause-after-step", false]]);
});

test("the Running header has the parallel stepper, and its raise posts set-parallel", async (t) => {
  const opened = await open(t, true, "", loopOptions());
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  const running = page.getByRole("region", { name: "Running" });
  await running.getByText("Parallel: 1 of 2 slots used · 1 ready").waitFor();
  await running.getByText("Set here; overrides the Paseo setting (3)").waitFor();
  posted.length = 0;

  await running.getByRole("button", { name: "More parallel" }).click();

  await page.waitForFunction(() => document.querySelectorAll("[role=status]").length > 0);
  assert.deepEqual(posted.map((p) => [p.action, p.n, p.from]), [["set-parallel", 3, 2]]);
});

test("the Loop menu lists each phase with Hold phase / Release phase… and posts them", async (t) => {
  const opened = await open(t, true, "", loopOptions());
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("button", { name: "Loop", exact: true }).click();
  const menu = page.getByRole("region", { name: "Loop menu" });
  await menu.getByRole("button", { name: "Hold phase" }).waitFor();
  posted.length = 0;

  await menu.getByRole("button", { name: "Hold phase" }).click();
  await menu.getByRole("button", { name: "Release phase…" }).click();

  await waitForPosts(2);
  assert.deepEqual(posted.map((p) => [p.action, p.phase]), [["hold-phase", "1-first"], ["release-phase", "2-next"]]);
});

test("a row at its PR step has no pause toggle", async (t) => {
  const opened = await open(t, true, "", loopOptions({ repo: loopFixture({ status: "pr-open", step: "pr" }) }));
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  const row = page.getByRole("article", { name: "Running S9" });
  await row.waitFor();

  // Only the page's own View log button is left; there is no pause toggle.
  assert.deepEqual(await row.getByRole("button").allTextContents(), ["View log"]);
});

test("an action that returns an undo token toasts Undo, and Undo posts the token", async (t) => {
  const opened = await open(t, true, "", loopOptions({ act: async (input) => (input.action === "undo" ? OK : UNDO) }));
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Hold phase" }).click();
  posted.length = 0;

  await page.getByRole("status").getByRole("button", { name: "Undo" }).click();

  await page.getByRole("status").filter({ hasText: "Undone." }).waitFor();
  assert.deepEqual(posted.map((p) => [p.action, p.token]), [["undo", "tok1"]]);
});

// A repo with a capped story (cap $10, so Raise offers $20) and a story stopped at the review round limit with two open findings.
function stoppedRepo() {
  const root = mkdtempSync(join(tmpdir(), "page-e2e-stopped-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, "wt");
  mkdirSync(join(worktree, ".harness"), { recursive: true });
  writeFileSync(join(worktree, ".harness", "state.md"), "## Review findings\n- [ ] blocking: Missing guard\n- [ ] blocking: Wrong total\n");
  story("1-first", "C1", { status: "blocked", block_kind: "cost-cap", blocked_at: "2026-12-01T09:00:00.000Z", cost_cap_usd: "10" }, root);
  story("1-first", "R1", { status: "blocked", block_kind: "step", step: "review", worktree, blocked_at: "2026-12-01T10:00:00.000Z", blocked_reason: "Review still has 2 blocking findings after 3 rounds; see ## Review findings in the worktree." }, root);
  return root;
}

const CAP_CONFIRM = { kind: "cap", story: { storyId: "C1", title: "Title of C1" }, fromUsd: 10, toUsd: 15 };
const ROUND_CONFIRM = { kind: "round", story: { storyId: "R1", title: "Title of R1" }, findings: ["Missing guard", "Wrong total"], round: 3, limit: 3 };
const askFirst = async (input) => {
  if (input.confirmed || input.action === "set-auto-confirm") return OK;
  return { ...OK, ok: false, error: "confirm", confirm: input.action === "raise-cap" ? CAP_CONFIRM : ROUND_CONFIRM };
};
const sentActions = () => posted.map((p) => [p.action, p.storyId, p.confirmed ?? false, p.capUsd ?? "", p.kind ?? "", p.on ?? ""].join(":"));

test("Raise cap asks with the cap change and an editable field; Confirm posts the typed cap, and Don't ask again turns auto-confirm on", async (t) => {
  const opened = await open(t, true, "", { repo: stoppedRepo(), act: askFirst });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  // Act 1: the first post comes back as a cap confirm.
  await page.getByRole("button", { name: "Raise cap to $20…" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("C1 Title of C1").waitFor();

  // Assert: the change is shown in dollars, the field starts at the proposed cap, and no spend estimate appears.
  await dialog.getByText("Cap: $10 → $15").waitFor();
  const field = dialog.getByRole("spinbutton", { name: "New cap in dollars" });
  assert.equal(await field.inputValue(), "15");
  assert.equal(await dialog.getByText(/estimate/i).count(), 0);

  // Act 2: type another cap, tick Don't ask again, confirm.
  await field.fill("17");
  await dialog.getByRole("checkbox", { name: "Don't ask again for this kind of action" }).check();
  await dialog.getByRole("button", { name: "Confirm" }).click();

  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(sentActions(), ["raise-cap:C1:false:20::", "raise-cap:C1:true:17::", "set-auto-confirm::false::cap:true"]);
});

test("Set custom cap opens the dialog from the card without posting, focuses the field, and Confirm posts confirmed with the typed cap", async (t) => {
  const opened = await open(t, true, "", { repo: stoppedRepo(), act: askFirst });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.getByRole("button", { name: "Set custom cap…" }).click();

  // Assert: opened from the card (nothing posted yet), field focused (waited for: focus moves after paint) and showing the card's next cap.
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("Cap: $10 → $20").waitFor();
  const field = dialog.getByRole("spinbutton", { name: "New cap in dollars" });
  await page.waitForFunction((el) => el === document.activeElement, await field.elementHandle());
  assert.deepEqual(posted, []);

  await field.fill("12");
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(sentActions(), ["raise-cap:C1:true:12::"]);
});

test("Grant one more round lists the findings and the next round with no money; Cancel posts nothing more", async (t) => {
  const opened = await open(t, true, "", { repo: stoppedRepo(), act: askFirst });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.getByRole("button", { name: "Grant one more round…" }).click();

  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("R1 Title of R1").waitFor();
  await dialog.getByText("Round 4 (limit 3 + 1)").waitFor();
  await dialog.getByText("Missing guard").waitFor();
  await dialog.getByText("Wrong total").waitFor();
  assert.equal(await dialog.getByText(/\$/).count(), 0, "no money figures");
  assert.equal(await dialog.getByRole("spinbutton").count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(sentActions(), ["grant-round:R1:false:::"]);

  // Confirm without the box ticked posts confirmed and no setting.
  await page.getByRole("button", { name: "Grant one more round…" }).click();
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(sentActions(), ["grant-round:R1:false:::", "grant-round:R1:false:::", "grant-round:R1:true:::"]);
});

test("Read findings shows and hides the findings on the card; Leave blocked hides the card until the page is reloaded", async (t) => {
  const opened = await open(t, true, "", { repo: stoppedRepo(), act: askFirst });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;
  const card = page.getByRole("article").filter({ hasText: "Review still has 2 blocking findings" });

  await card.getByRole("button", { name: "Read findings" }).click();
  await card.getByText("Missing guard").waitFor();
  await card.getByRole("button", { name: "Read findings" }).click();
  await card.getByText("Missing guard").waitFor({ state: "detached" });

  await card.getByRole("button", { name: "Leave blocked" }).click();
  await card.waitFor({ state: "detached" });
  assert.deepEqual(posted, [], "client-side only");
  await page.reload();
  await page.getByRole("article").filter({ hasText: "Review still has 2 blocking findings" }).waitFor();
});

test("the Loop menu holds the cap and round auto-confirm switches, shows the board's setting, and posts a change", async (t) => {
  const opened = await open(t, true, "", { repo: stoppedRepo(), autoConfirm: { cap: true, round: false, parallel: false }, act: askFirst });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.getByRole("button", { name: "Loop" }).click();

  const cap = page.getByRole("checkbox", { name: "Auto-confirm cost cap raises" });
  const round = page.getByRole("checkbox", { name: "Auto-confirm extra review rounds" });
  assert.equal(await cap.isChecked(), true);
  assert.equal(await round.isChecked(), false);
  const sent = page.waitForRequest((r) => r.method() === "POST");
  await round.check();
  await sent;
  assert.deepEqual(sentActions(), ["set-auto-confirm::false::round:true"]);
});

test("a refused auto-confirm change puts the Loop menu switch back", async (t) => {
  // Arrange: the server refuses every set-auto-confirm post.
  const refuse = async (input) => (input.action === "set-auto-confirm" ? { ...OK, ok: false, error: "Not allowed." } : askFirst(input));
  const opened = await open(t, true, "", { repo: stoppedRepo(), autoConfirm: { cap: false, round: false, parallel: false }, act: refuse });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;
  await page.getByRole("button", { name: "Loop" }).click();
  const round = page.getByRole("checkbox", { name: "Auto-confirm extra review rounds" });

  // Act
  const answered = page.waitForResponse((r) => r.request().method() === "POST");
  await round.click();
  await answered;
  // The switch goes back after the response is handled, so wait for it rather than reading once.

  // Assert: the post went out and the switch shows the board's unchanged setting.
  assert.deepEqual(sentActions(), ["set-auto-confirm::false::round:true"]);
  await round.waitFor();
  const deadline = Date.now() + 5000;
  while (await round.isChecked() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await round.isChecked(), false);
});

const LIVE = { state: "live", loaded: "abc1234", behind: 0, notLive: [], reloadNeeded: false, reason: null };

test("the top-bar pill says whether the plugin is live, behind, not connected, waiting for a reload or unknown", async (t) => {
  const cases = [
    [true, LIVE, "● Live"],
    [true, { ...LIVE, state: "behind", behind: 3, notLive: ["S1"] }, "○ 3 behind"],
    [false, LIVE, "⚠ Not connected"],
    [true, { ...LIVE, reloadNeeded: true }, "pulled, reload needed"],
    [true, { ...LIVE, state: "unknown", loaded: null, reason: "not a git checkout" }, "Live: unknown — not a git checkout"],
  ];
  for (const [isConnected, live, text] of cases) {
    // Arrange and act: open the page over a board carrying this live view.
    const opened = await open(t, isConnected, "", { live });
    if (!opened) return;
    const { page } = opened;
    await page.getByRole("heading", { name: "Needs you" }).waitFor();

    // Assert: the pill shows the matching text; the unknown pill also carries its reason.
    const pill = page.getByRole("status", { name: "Plugin live status" });
    assert.equal((await pill.innerText()).trim(), text);
    if (live.state === "unknown" && isConnected) assert.match(await pill.innerText(), /not a git checkout/);
  }
});

test("Show changes lists the not-live stories inside the card without a server call", async (t) => {
  const live = { ...LIVE, state: "behind", behind: 2, notLive: ["S7", "S8"] };
  const opened = await open(t, true, "", { live });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;
  const card = page.locator("article", { hasText: "2 merged stories are not running yet" });
  assert.equal(await card.getByText("S7", { exact: true }).count(), 0);

  await card.getByRole("button", { name: "Show changes" }).click();
  await card.getByText("S7", { exact: true }).waitFor();
  assert.ok(await card.getByText("S8", { exact: true }).isVisible());

  // The toggle is page-only: nothing was posted.
  assert.deepEqual(posted, []);
  await card.getByRole("button", { name: "Show changes" }).click();
  assert.equal(await card.getByText("S7", { exact: true }).count(), 0);
});

// Cycle 11: the Update dialog and Fetch.
const UPDATE = { loaded: "abc1234", branch: "main", clean: true, behind: 2, stories: ["S7", "S8"], refusal: null };
const updateAct = (update, pulled = OK) => async (input) => (input.action === "update-plugin" && !input.confirmed ? { ...OK, ok: false, error: "confirm", confirm: { kind: "update", update } } : input.action === "update-plugin" ? pulled : OK);
const BEHIND = { ...LIVE, state: "behind", behind: 2, notLive: ["S7", "S8"] };

test("Update plugin… shows the checkout and the stories that go live; Pull now posts confirmed and shows the reload note", async (t) => {
  const note = "Pulled. Reload the plugin in Paseo to run the new code.";
  const opened = await open(t, true, "", { live: BEHIND, act: updateAct(UPDATE, { ...OK, note }) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.locator("article", { hasText: "2 merged stories are not running yet" }).getByRole("button", { name: "Update plugin…" }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByText(/abc1234/).waitFor();
  assert.ok(await dialog.getByText(/main/).isVisible());
  assert.ok(await dialog.getByText(/clean/i).isVisible());
  assert.ok(await dialog.getByText(/2 commits behind/).isVisible());
  assert.ok(await dialog.getByText("S7", { exact: true }).isVisible());
  assert.ok(await dialog.getByText("S8", { exact: true }).isVisible());
  await dialog.getByRole("button", { name: "Pull now" }).click();

  await page.getByRole("status").filter({ hasText: note }).waitFor();
  assert.deepEqual(posted.map((p) => [p.action, p.confirmed ?? false]), [["update-plugin", false], ["update-plugin", true]]);
});

test("a refused update shows the reason and offers no Pull now", async (t) => {
  const opened = await open(t, true, "", { live: BEHIND, act: updateAct({ ...UPDATE, clean: false, refusal: "The checkout has uncommitted changes." }) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.locator("article", { hasText: "2 merged stories are not running yet" }).getByRole("button", { name: "Update plugin…" }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByText("The checkout has uncommitted changes.").waitFor();
  assert.ok(await dialog.getByText(/dirty/i).isVisible());
  assert.equal(await dialog.getByRole("button", { name: "Pull now" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(posted.map((p) => p.action), ["update-plugin"]);
});

test("Fetch in the Loop menu posts fetch-plugin and shows the refusal", async (t) => {
  const opened = await open(t, true, "", loopOptions({ act: async (input) => (input.action === "fetch-plugin" ? { ...OK, ok: false, error: "Fetched a moment ago; try again in a minute." } : OK) }));
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  await page.getByRole("button", { name: "Loop", exact: true }).click();
  await page.getByRole("region", { name: "Loop menu" }).getByRole("button", { name: "Fetch" }).click();

  await page.getByRole("status").filter({ hasText: "Fetched a moment ago; try again in a minute." }).waitFor();
  assert.deepEqual(posted.map((p) => p.action), ["fetch-plugin"]);
});

// Newest first, as the server sends them. The last one has no story or initiative (a plugin-wide action).
const ACTIVITY = [
  { at: "2026-12-01T14:00:00.000Z", who: "you", text: "You fetched the plugin", story: null },
  { at: "2026-12-01T13:00:00.000Z", who: "you", text: "You retried S5", story: "S5", initiative: "init" },
  { at: "2026-12-01T11:00:00.000Z", who: "loop", text: "Loop blocked S5 (step)", story: "S5", initiative: "init" },
  { at: "2026-12-01T10:00:00.000Z", who: "you", text: "You approved S1", story: "S1", initiative: "init" },
  { at: "2026-12-01T09:00:00.000Z", who: "loop", text: "Loop started S3", story: "S3", initiative: "init" },
];

test("the Activity rail item counts entries since the last visit; the section lists them, You and Loop chips filter, and a story id links to its page", async (t) => {
  const opened = await open(t, true, "", { activity: async ({ who }) => ACTIVITY.filter((e) => !who || e.who === who) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  const rail = page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: /^Activity/ });
  const counted = async () => (await rail.textContent()).replace(/^Activity\s*/, "");

  // Never visited: every entry is new.
  await rail.getByText("5", { exact: true }).waitFor();

  // Opening the section lists the entries newest first and clears the count.
  await rail.click();
  const section = page.getByRole("region", { name: "Activity" });
  await section.getByText("Loop started S3").waitFor();
  assert.equal(await section.getByRole("listitem").count(), 5);
  await section.getByRole("listitem").first().getByText("You fetched the plugin").waitFor();
  await section.getByRole("listitem").nth(2).getByText("Loop blocked S5 (step)").waitFor();
  await rail.getByText("0", { exact: true }).waitFor();

  // A story id links to the Story page for its own repo and initiative; an entry with no story has no link.
  const token = new URL(page.url()).pathname.split("/")[1];
  const link = section.getByRole("link", { name: "S5" }).first();
  const href = new URL(await link.getAttribute("href"), page.url());
  assert.equal(href.pathname, `/${token}/story/S5`);
  assert.equal(href.searchParams.get("repo"), repo);
  assert.equal(href.searchParams.get("initiative"), "init");
  assert.equal(await section.getByRole("link").count(), 4);

  // The You and Loop chips filter the list, and pressing the pressed chip again shows both.
  await section.getByRole("button", { name: "Loop", exact: true }).click();
  assert.equal(await section.getByRole("listitem").count(), 2);
  assert.equal(await section.getByText("You retried S5").count(), 0);
  await section.getByRole("button", { name: "You", exact: true }).click();
  assert.equal(await section.getByRole("listitem").count(), 3);
  await section.getByRole("button", { name: "You", exact: true }).click();
  assert.equal(await section.getByRole("listitem").count(), 5);

  // The visit is remembered: a reload shows 0, and a last visit before the two newest entries shows 2.
  await page.reload();
  await rail.getByText("0", { exact: true }).waitFor();
  await page.evaluate(() => localStorage.setItem("orchestrator.activity-seen", "2026-12-01T12:00:00.000Z"));
  await page.reload();
  await rail.getByText("2", { exact: true }).waitFor();
  assert.equal(await counted(), "2");
});

// Newest first. L1 has everything (and 0 untested lines, a real zero); L2 merged with no commit, so everything but its id and title is unknown.
const LANDED = [
  { repo: "", initiative: "init", phaseDir: "1-first", id: "L1", title: "Show the tabs", pr: 355, mergedAt: "2026-12-02T10:00:00.000Z", commit: "abcdef1234567890", files: 4, paths: ["web/app.js"], tests: { passed: 12, total: 12 }, untestedChangedLines: 0, live: "live" },
  { repo: "", initiative: "init", phaseDir: "2-next", id: "L2", title: "Old fix", pr: null, mergedAt: null, commit: null, files: null, paths: [], tests: null, untestedChangedLines: null, live: "unknown" },
  { repo: "", initiative: "init", phaseDir: "2-next", id: "L3", title: "Not out yet", pr: 360, mergedAt: "2026-12-03T10:00:00.000Z", commit: "1234567abcdef", files: 2, paths: [], tests: { passed: 3, total: 4 }, untestedChangedLines: 7, live: "not-live" },
];

test("Landed shows the brief's columns with live marks and a dash for what is unknown, search refetches with q, a rail phase filters, a row opens its Story page and a commit click copies", async (t) => {
  const asked = [];
  const landed = async (params) => {
    asked.push(params);
    return LANDED.filter((r) => (!params.phase || r.phaseDir === params.phase) && (!params.q || r.title.toLowerCase().includes(params.q.toLowerCase()))).map((r) => ({ ...r, repo }));
  };
  const opened = await open(t, true, "", { landed });
  if (!opened) return;
  const { page } = opened;
  await page.addInitScript(() => { window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__copied.push(text); } }, configurable: true }); });
  await page.reload();
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  const rail = page.getByRole("navigation", { name: "Sections" });

  // Landed lists the brief's columns, newest first as the server sends them.
  await rail.getByRole("button", { name: "Landed", exact: true }).click();
  const section = page.getByRole("region", { name: "Landed" });
  for (const name of ["Story", "Title", "PR", "Commit", "Files", "Tests", "Untested changed lines", "Live"]) await section.getByRole("columnheader", { name }).waitFor();
  const rows = section.getByRole("row");
  await rows.nth(1).getByText("Show the tabs").waitFor();
  assert.equal(await rows.count(), 4);
  const cells = async (n) => (await rows.nth(n).getByRole("cell").allTextContents()).map((c) => c.trim());
  assert.deepEqual(await cells(1), ["L1", "Show the tabs", "#355", "abcdef1", "4", "12/12", "0", "● live"]);
  assert.deepEqual(await cells(2), ["L2", "Old fix", "—", "—", "—", "—", "—", "? unknown"]);
  assert.deepEqual((await cells(3)).slice(-1), ["○ not live"]);

  // Typing in the search box refetches with q.
  await page.getByRole("searchbox", { name: "Search" }).fill("fix");
  await section.getByText("Show the tabs").waitFor({ state: "detached" });
  assert.equal(asked.at(-1).q, "fix");
  assert.equal(await section.getByRole("row").count(), 2);
  await page.getByRole("searchbox", { name: "Search" }).fill("");
  await section.getByText("Show the tabs").waitFor();

  // A rail phase filters by its folder name, and pressing it again clears the filter.
  await rail.getByRole("button", { name: "Landed in phase 1" }).click();
  await section.getByText("Old fix").waitFor({ state: "detached" });
  assert.equal(asked.at(-1).phase, "1-first");
  assert.equal(await section.getByRole("row").count(), 2);
  await rail.getByRole("button", { name: "Landed in phase 1" }).click();
  await section.getByText("Old fix").waitFor();

  // A commit click copies the full commit and toasts; it does not leave the page.
  await section.getByRole("button", { name: "abcdef1" }).click();
  await page.getByRole("status").filter({ hasText: "Copied abcdef1" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__copied), ["abcdef1234567890"]);

  // A row click goes to the Story page for its own repo and initiative.
  const token = new URL(page.url()).pathname.split("/")[1];
  await section.getByRole("row").filter({ hasText: "L1" }).getByRole("cell").nth(1).click();
  await page.waitForURL((u) => u.pathname === `/${token}/story/L1`);
  const url = new URL(page.url());
  assert.equal(url.searchParams.get("repo"), repo);
  assert.equal(url.searchParams.get("initiative"), "init");
});

// An open story (S3 is pr-open in the fixture repo) as the server would send it: no cost anywhere.
const STORY_S3 = {
  header: { id: "S3", title: "Title of S3", status: "pr-open", phase: "1-first", pr: 7, step: "pr", round: 2 },
  trail: [
    { key: "planned", label: "Planned", state: "done", round: null, at: "2026-12-01T12:00:00.000Z", detail: "Plan: add the tabs." },
    { key: "implemented", label: "Implemented", state: "done", round: 2, at: "2026-12-01T13:30:00.000Z", detail: "Round 2 plan text" },
    { key: "reviewed", label: "Reviewed", state: "done", round: 2, at: "2026-12-01T14:00:00.000Z", detail: null },
    { key: "pr", label: "PR", state: "current", round: null, at: null, detail: null },
    { key: "ci", label: "CI", state: "todo", round: null, at: null, detail: null },
    { key: "merged", label: "Merged", state: "todo", round: null, at: null, detail: null },
    { key: "live", label: "Live", state: "todo", round: null, at: null, detail: null },
  ],
  files: [
    { path: "web/app.js", added: 12, removed: 3, untested: 2, pct: 80 },
    { path: "docs/notes.md", added: null, removed: null, untested: null, pct: null },
  ],
  lineage: { dependsOn: [{ id: "S1", title: "Title of S1" }], discoveredFrom: { id: "S5", title: "Title of S5" }, discovered: [{ id: "S9", title: "Title of S9" }] },
  outcome: { reviewRounds: 2, fixAttempts: 1, failedChecks: ["typecheck"], entries: [{ title: "Round 1 findings", lines: ["The tab count is off by one."] }] },
  card: {
    key: "S3:ready", kind: "ready-to-merge", kindLabel: "Ready to merge", story: { repo: "", initiative: "init", storyId: "S3", title: "Title of S3", phase: "1-first" },
    since: null, sentence: "PR #7 is green on the latest commit.", cap: null, round: null, ownedByFactory: false,
    buttons: [
      { action: "merge", label: "Merge…", primary: true, confirm: "merge", disabled: null, input: {} },
      { action: "pause-story", label: "Pause story", primary: false, confirm: null, disabled: null, input: {} },
    ],
  },
  trace: "S3 Title of S3\nPlanned 2026-12-01T12:00:00.000Z\nImplemented round 2",
};

const storyPath = (id) => `story/${id}?repo=${encodeURIComponent(repo)}&initiative=init`;
const withClipboard = async (page) => {
  await page.addInitScript(() => { window.__copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__copied.push(text); } }, configurable: true }); });
  await page.reload();
};

test("the Story page shows the header without a cost, a trail with times and a detail on click, files, lineage links, the outcome, the card's buttons and Copy trace", async (t) => {
  // Arrange: a server that knows S3 only; the card is S3's own.
  const asked = [];
  const story = async (params) => { asked.push(params); return params.id === "S3" ? { ...STORY_S3, card: { ...STORY_S3.card, story: { ...STORY_S3.card.story, repo } } } : { notFound: `${params.id} isn't in this initiative` }; };
  const opened = await open(t, true, storyPath("S3"), { story, act: async () => OK });
  if (!opened) return;
  const { page } = opened;
  await withClipboard(page);
  const section = page.getByRole("region", { name: "Story" });
  await section.getByRole("heading", { name: "S3 Title of S3" }).waitFor();
  const token = new URL(page.url()).pathname.split("/")[1];

  // The page asked for this story in its own repo and initiative.
  assert.deepEqual([asked.at(-1).id, asked.at(-1).repo, asked.at(-1).initiative], ["S3", repo, "init"]);

  // Header: status, phase, PR; never a cost.
  const header = await section.getByLabel("Story header").innerText();
  assert.match(header, /pr-open/);
  assert.match(header, /1-first/);
  assert.match(header, /PR #7/);
  assert.doesNotMatch(await section.innerText(), /\$|cost/i);

  // Trail: every node with its time; a node's detail opens on click.
  const trail = section.getByRole("list", { name: "Trail" });
  assert.equal(await trail.getByRole("listitem").count(), 7);
  assert.match(await trail.getByRole("listitem").nth(0).innerText(), /Planned[\s\S]*Dec 1/);
  assert.equal(await section.getByText("Round 2 plan text").count(), 0);
  await trail.getByRole("button", { name: /Implemented/ }).click();
  await section.getByText("Round 2 plan text").waitFor();

  // Files: counts, and a dash where the server could not know.
  const files = section.getByRole("table", { name: "Files" });
  assert.deepEqual((await files.getByRole("row").nth(1).getByRole("cell").allTextContents()).map((c) => c.trim()), ["web/app.js", "12", "3", "2", "80% Coverage"]);
  assert.match((await files.getByRole("link", { name: "Coverage" }).first().getAttribute("href")) ?? "", /coverage\?.*story=.*path=web%2Fapp\.js/);
  assert.deepEqual((await files.getByRole("row").nth(2).getByRole("cell").allTextContents()).map((c) => c.trim()), ["docs/notes.md", "—", "—", "—", "— Coverage"]);

  // Outcome.
  const outcome = await section.getByLabel("Outcome").innerText();
  assert.match(outcome, /2 review rounds/);
  assert.match(outcome, /typecheck/);
  assert.match(outcome, /The tab count is off by one\./);

  // The open story's card buttons post through the usual actions.
  posted.length = 0;
  await section.getByRole("button", { name: "Pause story" }).click();
  await page.getByRole("status").filter({ hasText: "Done." }).waitFor();
  assert.deepEqual(posted.map((p) => p.action), ["pause-story"]);
  await section.getByRole("button", { name: "Merge…" }).waitFor();

  // Copy trace copies the server's text and toasts.
  await section.getByRole("button", { name: "Copy trace" }).click();
  await page.getByRole("status").filter({ hasText: "Copied the trace" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__copied), [STORY_S3.trace]);

  // Lineage links go to the other stories' pages in the same repo and initiative.
  for (const id of ["S1", "S5", "S9"]) {
    const href = new URL(await section.getByLabel("Lineage").getByRole("link", { name: id }).getAttribute("href"), page.url());
    assert.equal(href.pathname, `/${token}/story/${id}`);
    assert.equal(href.searchParams.get("repo"), repo);
    assert.equal(href.searchParams.get("initiative"), "init");
  }
  await section.getByLabel("Lineage").getByRole("link", { name: "S5" }).click();
  await page.waitForURL((u) => u.pathname === `/${token}/story/S5`);
  await page.getByText("S5 isn't in this initiative").waitFor();
});

test("an unknown story id says it isn't in this initiative", async (t) => {
  const opened = await open(t, true, storyPath("V99"), { story: async ({ id }) => ({ notFound: `${id} isn't in this initiative` }) });
  if (!opened) return;
  const { page } = opened;

  await page.getByText("V99 isn't in this initiative").waitFor();
  assert.equal(await page.getByRole("heading", { name: /V99/ }).count(), 0);
});

// K1 has a conflict agent working (its card has View log); S9 is running.
function logRepo() {
  const root = mkdtempSync(join(tmpdir(), "page-e2e-log-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  story("1-first", "K1", { status: "blocked", block_kind: "pr", pr: "9", blocked_at: "2026-12-01T09:00:00.000Z", blocked_reason: "PR #9 conflicts with its base: GitHub can't merge it until the branch is updated.", conflict_fixer: "agent-k1" }, root);
  story("1-first", "S9", { status: "implementing", step: "implement", round: "1" }, root);
  return root;
}

test("View agent log opens the story's log from its card and from a Running row, and its story ids link to the Story page", async (t) => {
  // Arrange
  const asked = [];
  const agentLog = async (params) => { asked.push(params); return { text: `log of ${params.story}\nsecond line`, disabled: null }; };
  const root = logRepo();
  const opened = await open(t, true, "", { repo: root, agentLog });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  const token = new URL(page.url()).pathname.split("/")[1];

  // A story id on a card links to its page.
  const href = new URL(await page.locator("article", { hasText: "K1" }).getByRole("link", { name: "K1" }).getAttribute("href"), page.url());
  assert.equal(href.pathname, `/${token}/story/K1`);
  assert.equal(href.searchParams.get("repo"), root);

  // Act 1: View log on the card.
  await page.getByRole("button", { name: "View log" }).click();

  // Assert 1: the text opens in a dialog; the request names the story, never an agent.
  const dialog = page.getByRole("dialog", { name: "Agent log" });
  await dialog.getByText(/log of K1/).waitFor();
  assert.match(await dialog.innerText(), /second line/);
  assert.deepEqual([asked.at(-1).story, asked.at(-1).repo, asked.at(-1).initiative, asked.at(-1).agentId], ["K1", root, "init", undefined]);
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await page.getByRole("dialog", { name: "Agent log" }).count(), 0);

  // Act 2: View log on a Running row.
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  const row = page.getByRole("article", { name: "Running S9" });
  await row.getByRole("link", { name: "S9" }).waitFor();
  await row.getByRole("button", { name: "View log" }).click();

  // Assert 2
  await page.getByRole("dialog", { name: "Agent log" }).getByText(/log of S9/).waitFor();
});

test("View agent log is disabled with the reason on a card and a Running row when not connected", async (t) => {
  const asked = [];
  const opened = await open(t, false, "", { repo: logRepo(), agentLog: async (params) => { asked.push(params); return { text: null, disabled: "Not connected — open the Control Room from Paseo" }; } });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  const onCard = page.locator("article", { hasText: "K1" }).getByRole("button", { name: "View log" });
  assert.equal(await onCard.isDisabled(), true);
  assert.match(await onCard.getAttribute("title"), /Not connected/);

  await page.keyboard.press("g");
  await page.keyboard.press("r");
  const onRow = page.getByRole("article", { name: "Running S9" }).getByRole("button", { name: "View log" });
  assert.equal(await onRow.isDisabled(), true);
  assert.match(await onRow.getAttribute("title"), /Not connected/);
  assert.deepEqual(asked, []);
});

test("Back from the board returns to the Story page it left", async (t) => {
  // Arrange: the Story page for S3, then a rail click that leaves it for the board.
  const story = async (params) => ({ ...STORY_S3, card: { ...STORY_S3.card, story: { ...STORY_S3.card.story, repo } }, asked: params });
  const opened = await open(t, true, storyPath("S3"), { story, act: async () => OK });
  if (!opened) return;
  const { page } = opened;
  const section = page.getByRole("region", { name: "Story" });
  await section.getByRole("heading", { name: "S3 Title of S3" }).waitFor();
  await page.getByRole("button", { name: /Running/ }).first().click();
  await section.waitFor({ state: "detached" });

  // Act
  await page.goBack();

  // Assert: the address and the page agree again.
  await section.getByRole("heading", { name: "S3 Title of S3" }).waitFor();
});

// A map with one code file (two changed-and-untested lines, one half circle, one non-code line) and one document.
const line = (n, text, gutter, changed, fn = null, tests = []) => ({ n, text, gutter, changed, fn, tests, branches: null });
const COVERED = { id: "src/features.test.ts > parses", layer: "unit", last: "passed", flaky: false };
const COVERAGE = {
  source: "worktree",
  granularity: "function",
  map: { commit: "8f4b5440000", builtAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() },
  reason: null,
  files: [
    { path: "src/features.ts", code: true, pct: null, untestedChanged: 2, lines: [
      line(46, "export function parseFeatureMap(text) {", "tested", false, "parseFeatureMap", [COVERED]),
      line(47, "  const rows = split(text);", "tested", true, "parseFeatureMap", [COVERED]),
      line(48, "  return rows.map(read);", "untested", true, "parseFeatureMap"),
      line(49, "}", null, false),
      line(60, "export const unusedFlag = true;", "untested", true, "unusedFlag"),
      line(61, "export const maybe = a || b;", "half", false, "maybe"),
    ] },
    { path: "README.md", code: false, pct: null, untestedChanged: 0, lines: [] },
  ],
};
const coverageStubFor = (answer, seen = []) => async (route, params) => {
  const filters = { scope: params.scope ?? "changed", layer: params.layer ?? "both", sort: params.sort ?? "untested-changed" };
  if (route === "file") seen.push(params);
  return route === "summary" ? coveragePage(answer, filters) : coverageFile({ ...answer, files: answer.files.filter((f) => f.path === params.path) }, filters.layer, { half: params.half === "1" });
};
const coverageStub = coverageStubFor(COVERAGE);
// The same map at block level: the half line says which branch never ran, and line 62 is a changed half line.
const BLOCK_COVERAGE = {
  ...COVERAGE,
  granularity: "block",
  files: [
    { ...COVERAGE.files[0], lines: [
      ...COVERAGE.files[0].lines.slice(0, 5),
      { ...line(61, "export const maybe = a || b;", "half", false, "maybe", [COVERED]), branches: "1 of 2 branches" },
      { ...line(62, "if (a) b();", "half", true, "maybe", [COVERED]), branches: "1 of 2 branches" },
    ] },
    COVERAGE.files[1],
  ],
};

test("g c opens Coverage; n focuses the next changed-and-untested gutter cell; Enter opens its popover; click pins it", async (t) => {
  const opened = await open(t, true, "", { coverage: coverageStub });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  // Act: g c opens the section, which shows the header, the legend with yellow greyed out, and the file list.
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  const section = page.getByRole("region", { name: "Coverage" });
  await section.getByRole("heading", { name: /^Coverage from commit 8f4b544, \d+ min ago · function-level$/ }).waitFor();
  assert.ok(await section.getByText(/needs block coverage/).isVisible());
  assert.equal(await section.getByLabel("Half tested", { exact: true }).getAttribute("aria-disabled"), "true");
  assert.ok(await section.getByRole("button", { name: /^src\/features\.ts/ }).isVisible());
  await section.getByRole("button", { name: "Changed in story" }).waitFor();
  await section.getByRole("button", { name: "Unit" }).waitFor();

  // n walks the changed-and-untested lines in order and wraps; N goes back.
  const cell = (name) => section.getByRole("button", { name });
  await cell("Line 48, changed, not tested, in parseFeatureMap").waitFor();
  await page.keyboard.press("n");
  await page.locator(":focus").and(cell(/^Line 48,/)).waitFor();
  await page.keyboard.press("n");
  await page.locator(":focus").and(cell(/^Line 60,/)).waitFor();
  await page.keyboard.press("n");
  await page.locator(":focus").and(cell(/^Line 48,/)).waitFor();
  await page.keyboard.press("N");
  await page.locator(":focus").and(cell(/^Line 60,/)).waitFor();

  // Enter opens the focused cell's popover; moving on closes it.
  await page.keyboard.press("N");
  await page.locator(":focus").and(cell(/^Line 48,/)).waitFor();
  await page.keyboard.press("Enter");
  const popover = section.getByRole("region", { name: "Line 48 details" });
  await popover.getByText("Not tested").waitFor();
  await popover.getByText("parseFeatureMap").waitFor();
  await page.keyboard.press("n");
  await popover.waitFor({ state: "detached" });

  // A click pins a cell's popover, and it stays while focus moves on.
  await cell(/^Line 47,/).click();
  const pinned = section.getByRole("region", { name: "Line 47 details" });
  await pinned.getByText("Tested by").waitFor();
  await pinned.getByText("src/features.test.ts > parses · unit · last passed").waitFor();
  await page.keyboard.press("n");
  await page.locator(":focus").and(cell(/^Line 48,/)).waitFor();
  assert.ok(await pinned.isVisible());

  // Clicking the pinned cell again unpins it, and Escape closes a pinned popover.
  await cell(/^Line 47,/).click();
  await pinned.waitFor({ state: "detached" });
  await cell(/^Line 47,/).click();
  await pinned.waitFor();
  await page.keyboard.press("Escape");
  await pinned.waitFor({ state: "detached" });
});

test("hovering a gutter cell opens its popover and leaving closes it", async (t) => {
  const opened = await open(t, true, "", { coverage: coverageStub });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  const section = page.getByRole("region", { name: "Coverage" });
  const cell = section.getByRole("button", { name: /^Line 48,/ });
  await cell.waitFor();

  // Act: hover
  await cell.hover();
  const popover = section.getByRole("region", { name: "Line 48 details" });
  await popover.getByText("Not tested").waitFor();

  // Assert: moving away closes it
  await page.mouse.move(0, 0);
  await popover.waitFor({ state: "detached" });
});

test("block coverage enables the yellow legend entry, names half circles, and the toggle makes n stop on changed half lines", async (t) => {
  const seen = [];
  const opened = await open(t, true, "", { coverage: coverageStubFor(BLOCK_COVERAGE, seen) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  // Act
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  const section = page.getByRole("region", { name: "Coverage" });
  await section.getByRole("heading", { name: /· block-level$/ }).waitFor();
  // The legend entry and the toggle follow the map's granularity, so they are there with no file open yet.
  assert.equal(await section.getByRole("checkbox", { name: "Include half-tested in n/N" }).count(), 1);

  // Assert: the legend entry is on (not greyed out) and the half circle is named with its branches.
  const legend = section.getByRole("list", { name: "Legend" });
  assert.equal(await legend.getByLabel("Half tested", { exact: true }).getAttribute("aria-disabled"), null);
  assert.equal(await legend.getByText(/block coverage/).count(), 0);
  const half = section.getByRole("button", { name: "Line 61, half tested, 1 of 2 branches, in maybe" });
  await half.waitFor();

  // The popover says which branches ran.
  await half.click();
  await section.getByRole("region", { name: "Line 61 details" }).getByText("Half tested · 1 of 2 branches").waitFor();
  await page.keyboard.press("Escape");

  // With the toggle off n skips half lines; with it on the page asks for half=1 and n stops on the changed one.
  const toggle = section.getByRole("checkbox", { name: "Include half-tested in n/N" });
  assert.equal(await toggle.isChecked(), false);
  assert.ok(seen.length > 0 && seen.every((p) => p.half === undefined));
  const asked = page.waitForRequest((r) => r.url().includes("half=1"));
  await toggle.check();
  await asked;
  await section.getByRole("button", { name: /^Line 62,/ }).waitFor();
  assert.ok(seen.some((p) => p.half === "1"));
  // (A focused checkbox swallows n, so start from a gutter cell: from line 60 the next stop is the half line 62.)
  await section.getByRole("button", { name: /^Line 60,/ }).click();
  await page.keyboard.press("n");
  await page.locator(":focus").and(section.getByRole("button", { name: /^Line 62,/ })).waitFor();
});

test("function coverage greys out the yellow legend entry and offers no half toggle", async (t) => {
  const opened = await open(t, true, "", { coverage: coverageStub });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  const section = page.getByRole("region", { name: "Coverage" });
  await section.getByRole("heading", { name: /· function-level$/ }).waitFor();
  assert.equal(await section.getByLabel("Half tested", { exact: true }).getAttribute("aria-disabled"), "true");
  assert.equal(await section.getByRole("checkbox", { name: /half-tested/ }).count(), 0);
});

const alphaFactory = () => ({
  project: "",
  manager: { agent: "", model: "", paths: [], promptMinutes: 10, seatRoute: { ladder: true, small: true, r2: true } },
  culture: "",
  seats: [],
  missions: [{ id: "m-alpha", outcome: "Ship the alpha.", manager: "", repo: "", slices: [{ id: "s-one", mission: "m-alpha", state: parseSliceState({ run: "on", phase: "build", seat: "builder" }), spec: "", design: "", proof: "" }] }],
});

test("Running shows the story pipeline next to factory missions", async (t) => {
  const opened = await open(t, true, "", { boardInputs: { factory: alphaFactory(), external: () => true } });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("g");
  await page.keyboard.press("r");

  await page.getByRole("heading", { name: "Story pipeline" }).waitFor();
  assert.ok(await page.getByRole("heading", { name: "Factory" }).isVisible());
  assert.ok(await page.getByText("S9 Title of S9").isVisible());
  assert.ok(await page.getByText("external", { exact: true }).isVisible());
  assert.ok(await page.getByText("m-alpha").isVisible());
  assert.ok(await page.getByText("s-one · phase build · builder").isVisible());
});

test("Running leaves a factory-owned run out of the pipeline rows and keys skip it", async (t) => {
  const opened = await open(t, true, "", { boardInputs: { factory: alphaFactory(), adopted: () => true, listed: () => true } });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await page.keyboard.press("j");

  await page.getByText("s-one · phase build · builder").waitFor();
  assert.equal(await page.getByRole("article", { name: /^Running / }).count(), 0);
  assert.equal(await page.locator(".card.focused").count(), 0);
});

test("Running keeps a factory-owned run as a pipeline row when its slice is not listed, and j focuses it", async (t) => {
  const opened = await open(t, true, "", { boardInputs: { factory: alphaFactory(), adopted: () => true, listed: () => false } });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await page.keyboard.press("j");

  assert.ok(await page.getByRole("article", { name: "Running S9" }).isVisible());
  assert.ok(await page.getByText("factory", { exact: true }).isVisible());
  assert.equal(await page.locator(".card.focused").count(), 1);
});

test("Running says so when no story-pipeline run or factory slice is live", async (t) => {
  const opened = await open(t, true, "", { repo: loopFixture({ status: "todo" }) });
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();

  await page.keyboard.press("g");
  await page.keyboard.press("r");

  await page.getByText("No story-pipeline run is live.").waitFor();
  assert.ok(await page.getByText("No factory slice is running.").isVisible());
});
