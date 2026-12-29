import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { buildBoard } from "../server/control-room-board.ts";
import { startConsoleServer } from "../server/console-server.ts";

// The repo dropdown and the empty-repo view, in a real browser over a real console server.

const webDir = new URL("./", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const cleanups = [];
let browser = null;
let skipReason = null;
let planned;
let empty;

before(async () => {
  planned = mkdtempSync(join(tmpdir(), "picker-e2e-planned-"));
  empty = mkdtempSync(join(tmpdir(), "picker-e2e-empty-"));
  cleanups.push(() => rmSync(planned, { recursive: true, force: true }), () => rmSync(empty, { recursive: true, force: true }));
  const dir = join(planned, ".harness", "initiatives", "init", "phases", "1-first", "stories");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "S1.md"), "---\nid: S1\ntitle: Title of S1\nstatus: awaiting-approval\n---\n\nBody.\n");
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

const option = (root, name, over = {}) => ({ root, name, hasInitiatives: true, active: false, agents: 0, lastActivityAt: null, compat: null, ...over });

const compat = {
  score: 70,
  commit: "abc1234def5678900000000000000000000000aa",
  failing: [
    { label: "Tests run", fix: "Add an npm test script." },
    { label: "Typecheck", fix: "Add a typecheck script." },
    { label: "Agent notes", fix: "Add an AGENTS.md." },
    { label: "Lint", fix: "Add a lint script." },
  ],
};

// `state.defaultRepo` can change between polls; `state.plans` collects what Plan an initiative posted.
async function open(t, path = "") {
  if (skipReason) {
    t.skip(skipReason);
    return null;
  }
  const state = { defaultRepo: empty, plans: [], acts: [] };
  const dir = mkdtempSync(join(tmpdir(), "picker-e2e-state-"));
  const server = await startConsoleServer({
    port: 0,
    stateFile: join(dir, "control-room.json"),
    webDir,
    pollMs: 100,
    board: async () => ({
      ...buildBoard({ repos: [planned], connected: true, rows: [], baseCap: 10, adopted: () => false }),
      picker: {
        repos: [option(empty, "empty-repo", { hasInitiatives: false, active: true, agents: 2, lastActivityAt: new Date().toISOString(), compat }), option(planned, "planned-repo")],
        defaultRepo: state.defaultRepo,
      },
    }),
    act: async (raw) => {
      state.acts.push(raw);
      return state.refuse ? { ok: false, error: state.refuse, state: null, agentId: null, undo: null, confirm: null } : { ok: true, error: null, state: null, agentId: null, undo: null, confirm: null, note: "score 70/100 at abc1234" };
    },
    planInitiative: async (input) => {
      state.plans.push(input);
      return { ok: true, error: null, epic: ".harness/initiatives/x/phases/1-x", agentId: "arch-1" };
    },
  });
  const context = await browser.newContext();
  t.after(async () => {
    await context.close();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(server.url + path);
  return { page, state, url: server.url };
}

test("the dropdown lists active repos first and opens on the default repo, whose empty view offers Plan an initiative", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page } = opened;

  await page.getByText("No initiatives yet").waitFor();

  const select = page.getByRole("combobox", { name: "Repo" });
  assert.equal(await select.inputValue(), empty);
  const labels = await select.locator("option").allTextContents();
  assert.deepEqual(labels, ["● empty-repo — 2 agents active · no initiatives · 70/100", "planned-repo · 1 needs you · not scored"]);
  assert.ok(await page.getByRole("button", { name: "Plan an initiative" }).isVisible());
  // The other repo's card is not on this repo's board.
  assert.equal(await page.getByText("Title of S1").count(), 0);
});

test("a picked repo goes into the address, survives a reload, and a later poll's default does not switch it", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page, state } = opened;
  await page.getByText("No initiatives yet").waitFor();

  await page.getByRole("combobox", { name: "Repo" }).selectOption(planned);

  await page.getByText("Title of S1").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("repo"), planned);
  state.defaultRepo = empty;
  await page.reload();
  await page.getByText("Title of S1").waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Repo" }).inputValue(), planned);
});

test("with nothing picked, the first default holds even when a later poll names another repo", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page, state } = opened;
  await page.getByText("No initiatives yet").waitFor();

  state.defaultRepo = planned;
  await page.waitForTimeout(500);

  assert.equal(await page.getByRole("combobox", { name: "Repo" }).inputValue(), empty);
  assert.ok(await page.getByText("No initiatives yet").isVisible());
});

test("Plan an initiative posts the repo, name and first phase, and says the architect started", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page, state } = opened;
  await page.getByText("No initiatives yet").waitFor();

  await page.getByRole("button", { name: "Plan an initiative" }).click();
  await page.getByLabel("Initiative", { exact: true }).fill("Ship search");
  await page.getByLabel("First phase").fill("Index");
  await page.getByRole("button", { name: "Start the architect" }).click();

  await page.getByText("The architect started in Paseo.").waitFor();
  assert.deepEqual(state.plans, [{ repo: empty, title: "Ship search", phase: "Index" }]);
});

test("the empty view lists the top three failing checks with their fixes, and the score line names the commit", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page } = opened;

  await page.getByText("No initiatives yet").waitFor();

  // Three fixes, in order; the fourth failing check is left out.
  const items = await page.getByRole("region", { name: "No initiatives" }).getByRole("listitem").allTextContents();
  assert.deepEqual(items, ["Tests run: Add an npm test script.", "Typecheck: Add a typecheck script.", "Agent notes: Add an AGENTS.md."]);
  assert.ok(await page.getByText("Agent score 70/100 at abc1234").isVisible());
  // A repo that was never scored has no score to show.
  await page.getByRole("combobox", { name: "Repo" }).selectOption(planned);
  await page.getByText("Title of S1").waitFor();
  assert.ok(await page.getByText("Not scored yet").isVisible());
  assert.equal(await page.getByText("Agent score").count(), 0);
});

test("Re-check posts recheck-compat with the shown repo", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page, state } = opened;
  await page.getByText("No initiatives yet").waitFor();

  // Act
  await page.getByRole("button", { name: "Re-check" }).click();

  // Assert: the person sees the result, and the post carried the shown repo
  await page.getByRole("status").filter({ hasText: /^score 70\/100 at abc1234$/ }).waitFor();
  assert.deepEqual(state.acts, [{ repo: empty, action: "recheck-compat" }]);
});

test("a refused Re-check shows the reason, not \"Re-checked.\"", async (t) => {
  const opened = await open(t);
  if (!opened) return;
  const { page, state } = opened;
  await page.getByText("No initiatives yet").waitFor();
  state.refuse = "not a git repository";

  await page.getByRole("button", { name: "Re-check" }).click();

  await page.getByText("not a git repository").waitFor();
  assert.equal(await page.getByText("Re-checked.").count(), 0);
});
