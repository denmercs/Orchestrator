import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { buildBoard, withLive } from "../server/control-room-board.ts";
import { dispatch } from "../server/control-actions.ts";
import { startConsoleServer } from "../server/console-server.ts";

const webDir = new URL("./", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const cleanups = [];
let browser = null;
let skipReason = null;
let repo;
let connected = true;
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
    act: (input) => {
      posted.push(input);
      if (options.act) return options.act(input);
      return dispatch(input, { port, connected: async () => isConnected, activityFile: join(dir, "activity.jsonl") });
    },
  });
  cleanups.push(() => server.stop());
  return server;
}

async function open(t, isConnected, path = "", options = {}) {
  if (skipReason) return t.skip(skipReason), null;
  const server = await serve(isConnected, options);
  const context = await browser.newContext();
  cleanups.push(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const origin = new URL(server.url).origin;
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(server.url + path);
  return { page, origin, requests };
}

test("the tab counts what needs you, Needs you shows first, and every request stays on 127.0.0.1", async (t) => {
  const opened = await open(t, true, "story/V1");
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

  assert.equal(await row.getByRole("button").count(), 0);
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

  // Assert: opened from the card (nothing posted yet), field focused and showing the card's next cap.
  const dialog = page.getByRole("dialog", { name: "Confirm" });
  await dialog.getByText("Cap: $10 → $20").waitFor();
  const field = dialog.getByRole("spinbutton", { name: "New cap in dollars" });
  assert.equal(await field.evaluate((el) => el === document.activeElement), true);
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
