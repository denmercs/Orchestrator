import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { debriefPageUrl, planUrl, stopPlanServer } from "./plan-server";

const made: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-server-"));
  made.push(dir);
  return dir;
};
after(() => {
  stopPlanServer();
  made.forEach((dir) => { rmSync(dir, { recursive: true, force: true }); });
});

function planFixture() {
  const epicDir = scratch();
  writeFileSync(join(epicDir, "architecture.md"), "# Plan\n");
  const file = join(epicDir, "rendered.html");
  writeFileSync(file, "<html><body>the plan</body></html>");
  return { epicDir, render: () => file };
}

test("a phase's plan URL serves its rendered page and its version, and a wrong token is 404", async () => {
  const url = await planUrl("phase-a", planFixture());

  const page = await fetch(url);
  const version = await fetch(`${url}/version`);
  const wrong = await fetch(url.replace(/[a-f0-9]{48}$/, "0".repeat(48)));
  const post = await fetch(url, { method: "POST" });
  const other = await fetch(`${url}/other`);

  assert.equal(page.status, 200);
  assert.match(await page.text(), /the plan/);
  assert.equal(version.status, 200);
  assert.match(await version.text(), /^\d+/);
  assert.equal(wrong.status, 404);
  assert.equal(post.status, 404);
  assert.equal(other.status, 404);
});

function debriefFixture(done = () => ({ ok: true, error: null as string | null })) {
  const dir = scratch();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "debrief.html"), "<html><body>the debrief</body></html>");
  writeFileSync(join(dir, "secret.txt"), "not a page");
  return { dir, done };
}

test("a debrief URL ends in its token and a slash, serves debrief.html, and gives the same URL for the same key", async () => {
  const page = debriefFixture();
  const url = await debriefPageUrl("d-a", page);

  const res = await fetch(url);

  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/debrief\/[a-f0-9]{48}\/$/);
  assert.equal(await debriefPageUrl("d-a", page), url);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /the debrief/);
});

test("a debrief with no debrief.html is 404", async () => {
  const url = await debriefPageUrl("d-none", { dir: scratch(), done: () => ({ ok: true, error: null }) });

  assert.equal((await fetch(url)).status, 404);
});

test("POST done calls done once per request: 200 when it works, 409 with its error when it fails", async () => {
  let calls = 0;
  const okUrl = await debriefPageUrl("d-ok", debriefFixture(() => {
    calls++;
    return { ok: true, error: null };
  }));
  const badUrl = await debriefPageUrl("d-bad", debriefFixture(() => ({ ok: false, error: "no render yet" })));

  const first = await fetch(`${okUrl}done`, { method: "POST" });
  const second = await fetch(`${okUrl}done`, { method: "POST" });
  const bad = await fetch(`${badUrl}done`, { method: "POST" });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(calls, 2);
  assert.equal(bad.status, 409);
  assert.equal(await bad.text(), "no render yet");
});

test("nothing else is readable: wrong tokens, other files, other methods, and cross-adapter tokens are 404", async () => {
  let calls = 0;
  const debriefUrl = await debriefPageUrl("d-x", debriefFixture(() => {
    calls++;
    return { ok: true, error: null };
  }));
  const planU = await planUrl("phase-x", planFixture());
  const debriefToken = /debrief\/([a-f0-9]{48})/.exec(debriefUrl)![1];
  const planToken = /plan\/([a-f0-9]{48})/.exec(planU)![1];
  const origin = new URL(debriefUrl).origin;

  const statuses = await Promise.all([
    fetch(`${origin}/debrief/${"0".repeat(48)}/`),
    fetch(`${origin}/debrief/${"0".repeat(48)}/done`, { method: "POST" }),
    fetch(`${debriefUrl}secret.txt`),
    fetch(`${debriefUrl}done`),
    fetch(debriefUrl, { method: "POST" }),
    fetch(`${origin}/plan/${debriefToken}`),
    fetch(`${origin}/debrief/${planToken}/`),
    fetch(`${origin}/debrief/${planToken}/done`, { method: "POST" }),
  ]);

  assert.deepEqual(statuses.map((res) => res.status), Array(8).fill(404));
  assert.equal(calls, 0);
});
