import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { buildBoard } from "../server/control-room-board.ts";
import { dispatch } from "../server/control-actions.ts";
import { startConsoleServer } from "../server/console-server.ts";

const webDir = new URL("./", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const cleanups = [];
let browser = null;
let skipReason = null;
let repo;
let connected = true;
const posted = [];

// One story per kind that matters here: S1 waits for approval, S5 is step-blocked, S9 runs but has been quiet for an hour.
function story(phase, id, fields) {
  const dir = join(repo, ".harness", "initiatives", "init", "phases", phase, "stories");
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
async function serve(isConnected) {
  const dir = mkdtempSync(join(tmpdir(), "page-e2e-state-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const port = { story: async () => ({ status: "implementing", agent: "a1", waitingOn: null }) };
  const server = await startConsoleServer({
    port: 0,
    stateFile: join(dir, "control-room.json"),
    webDir,
    board: async () => buildBoard({ repos: [repo], connected: isConnected, rows: [], baseCap: 10, adopted: () => false, repoUrls: { [repo]: "https://github.com/o/r" } }),
    act: (input) => {
      posted.push(input);
      return dispatch(input, { port, connected: async () => isConnected, activityFile: join(dir, "activity.jsonl") });
    },
  });
  cleanups.push(() => server.stop());
  return server;
}

async function open(t, isConnected, path = "") {
  if (skipReason) return t.skip(skipReason), null;
  const server = await serve(isConnected);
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

test("the ready-to-merge primary is a link to the PR, not a posted action", async (t) => {
  const opened = await open(t, true);
  if (!opened) return;
  const { page } = opened;
  await page.getByRole("heading", { name: "Needs you" }).waitFor();
  posted.length = 0;

  const link = page.locator("article", { hasText: "S3" }).getByRole("link", { name: "Review & merge" });
  await link.waitFor();

  assert.equal(await link.getAttribute("href"), "https://github.com/o/r/pull/7");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.deepEqual(posted, []);
});
