import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storyDecisions } from "./decision-log";
import { alertEvents, alertKey, createAlerts, type AlertEvent, type AlertStory } from "./alerts";

const freshFile = () => join(mkdtempSync(join(tmpdir(), "alerts-")), "alerts.json");
const ok = { ok: true, status: 200 } as Response;
const alert = { key: "s1.md:cap:t1", title: "Orchestrator: H10 needs you", body: "Raise the cap or leave it stopped.", ntfyBody: "Raise the cap (ntfy).", story: "s1.md" };

// A fake ntfy and host that record what they were given; `ntfyDown` makes ntfy fail while it is true.
function rig(options: { ntfy?: string; host?: boolean; file?: string; ntfyAllowed?: (alert: AlertEvent) => boolean } = {}) {
  const posts: { url: string; title: string; body: string }[] = [];
  const toasts: { title: string; body: string; key: string }[] = [];
  const state = { ntfyDown: false, hostDown: false };
  const file = options.file ?? freshFile();
  const alerts = createAlerts({
    file,
    ntfy: () => options.ntfy ?? "https://ntfy.example/topic",
    host: () => options.host ?? true,
    ntfyAllowed: options.ntfyAllowed,
    fetch: async (url, init) => {
      if (state.ntfyDown) throw new Error("ntfy unreachable");
      posts.push({ url: String(url), title: String(((init as RequestInit).headers as Record<string, string>).Title), body: String(init?.body) });
      return ok;
    },
    notify: (toast) => {
      if (state.hostDown) throw new Error("host notification failed");
      toasts.push(toast);
    },
  });
  return { alerts, posts, toasts, state, file };
}

test("send goes through both adapters once per key, and not again after a restart; a failing adapter is retried next call; empty ntfy URL / host off skip that adapter", async () => {
  const file = freshFile();
  const first = rig({ file });
  first.state.ntfyDown = true;

  // A failing adapter is logged, never thrown; the host one still delivers.
  await first.alerts.send(alert);
  assert.equal(first.toasts.length, 1);
  assert.equal(first.posts.length, 0);

  // Next call retries ntfy only: the host toast is not repeated.
  first.state.ntfyDown = false;
  await first.alerts.send(alert);
  assert.deepEqual(first.posts, [{ url: "https://ntfy.example/topic", title: alert.title, body: alert.ntfyBody }]);
  assert.equal(first.toasts.length, 1);
  assert.deepEqual(first.toasts[0], { title: alert.title, body: alert.body, key: alert.key });

  // Same key again, and again after a restart (a new store on the same file): nothing more is sent.
  await first.alerts.send(alert);
  const restarted = rig({ file });
  await restarted.alerts.send(alert);
  assert.equal(first.posts.length, 1);
  assert.equal(first.toasts.length, 1);
  assert.equal(restarted.posts.length + restarted.toasts.length, 0);
  assert.deepEqual(readdirSync(join(file, "..")), ["alerts.json"], "no temp file is left behind");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).sent["s1.md"][alert.key].sort(), ["host", "ntfy"]);

  // An empty ntfy URL skips ntfy; host off skips the toast. A key counts as sent once every enabled adapter took it.
  const noNtfy = rig({ ntfy: "" });
  await noNtfy.alerts.send(alert);
  assert.equal(noNtfy.posts.length, 0);
  assert.equal(noNtfy.toasts.length, 1);
  const noHost = rig({ host: false });
  await noHost.alerts.send(alert);
  assert.equal(noHost.posts.length, 1);
  assert.equal(noHost.toasts.length, 0);
});

test("only the last 20 keys per story are kept", async () => {
  const { alerts, file } = rig();
  for (let i = 0; i < 25; i++) await alerts.send({ ...alert, key: `k${i}` });
  const keys = Object.keys(JSON.parse(readFileSync(file, "utf8")).sent["s1.md"]);
  assert.equal(keys.length, 20);
  assert.equal(keys[0], "k5");
});

const link = "http://127.0.0.1:4100/SECRET-TOKEN/story/H10?repo=/work/repo&initiative=industry-parity";
const story = (meta: Record<string, string>) => ({ id: "H10", path: "/work/repo/stories/h10.md", meta: { title: "Harden retries", ...meta } });

test("alertEvents returns only blocked stories with alert set; the body names story, plain cause, one-line evidence, action and link; the ntfy body has no token, repo= or path", () => {
  // Blocked without `alert` (verify, ci, a repo-setup guardrail), or `alert` on a story that is not blocked: nothing.
  assert.deepEqual(alertEvents("industry-parity", story({ status: "blocked", block_cause: "verify" }), link), []);
  assert.deepEqual(alertEvents("industry-parity", story({ status: "in-progress", alert: "guardrail" }), link), []);

  // A blocked story with `alert` set gives one event, keyed by story path, cause and block time.
  const evidence = "x".repeat(300);
  const [event, ...rest] = alertEvents(
    "industry-parity",
    story({ status: "blocked", alert: "same-test-failing", blocked_at: "t9", blocked_reason: `${evidence}\nsecond line` }),
    link,
  );
  assert.equal(rest.length, 0);
  assert.equal(event.key, "/work/repo/stories/h10.md:same-test-failing:t9");
  assert.equal(event.story, "/work/repo/stories/h10.md");
  assert.equal(event.title, "Orchestrator: H10 needs you");

  // Host body: four lines, with the full link.
  assert.deepEqual(event.body.split("\n"), [
    "industry-parity H10 — Harden retries",
    `the same tests keep failing: ${"x".repeat(200)}`,
    "Read the advisor's verdict (## Advisor in .harness/state.md), then Retry",
    link,
  ]);

  // ntfy body: same text, but the link line names where to look, with no token, repo= or path.
  const lines = event.ntfyBody.split("\n");
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(0, 3), event.body.split("\n").slice(0, 3));
  assert.equal(lines[3], "Control Room: industry-parity / H10");
  assert.doesNotMatch(event.ntfyBody, /SECRET-TOKEN|repo=|\/work\/repo|127\.0\.0\.1/);

  // Each alert cause has its own fixed action line.
  const action = (alert: string) => alertEvents("i", story({ status: "blocked", alert }), link)[0].body.split("\n")[2];
  assert.equal(action("cost-ceiling"), "Raise the cap or leave it stopped");
  assert.equal(action("second-review"), "Read the second Review's findings and fix or override them");
  assert.equal(action("guardrail"), "Fix the rule violation named above, then Retry");
});

test("schedule(targets) sends each new event once, seeds without sending on first run, never rejects when an adapter throws", async () => {
  const blocked = (blockedAt: string, id = "H10"): AlertStory => ({
    id,
    path: `/work/repo/stories/${id}.md`,
    meta: { title: "Harden retries", status: "blocked", alert: "guardrail", blocked_at: blockedAt },
  });
  const target = (...stories: AlertStory[]) => [{ slug: "industry-parity", stories, link: (s: AlertStory) => `http://127.0.0.1:4100/TOKEN/story/${s.id}` }];
  const { alerts, posts, toasts, state, file } = rig();

  // First run, no record: what is blocked now counts as told, so nothing is sent, and the record now exists.
  await alerts.schedule(target(blocked("t1")));
  assert.equal(posts.length + toasts.length, 0);
  assert.ok(readFileSync(file, "utf8"));

  // A new block (new blocked_at) and a second story are each sent once: ntfy gets the link-free body, the host the full one.
  const now = [blocked("t1"), blocked("t2"), blocked("t3", "H11")];
  await alerts.schedule(target(...now));
  assert.equal(posts.length, 2);
  assert.equal(toasts.length, 2);
  assert.match(toasts[0].body, /TOKEN/);
  assert.doesNotMatch(posts[0].body, /TOKEN|127\.0\.0\.1/);
  assert.match(posts[0].body, /Control Room: industry-parity \/ H10/);

  // Same events next tick: nothing more.
  await alerts.schedule(target(...now));
  assert.equal(posts.length, 2);
  assert.equal(toasts.length, 2);

  // A host that throws never rejects the pass; ntfy still delivers, and the next tick gives the host its turn only.
  state.hostDown = true;
  await assert.doesNotReject(alerts.schedule(target(blocked("t4"))));
  assert.equal(posts.length, 3);
  assert.equal(toasts.length, 2);
  state.hostDown = false;
  await alerts.schedule(target(blocked("t4")));
  assert.equal(posts.length, 3, "ntfy already took it");
  assert.equal(toasts.length, 3);
  await alerts.settled();

  // An unreadable record is seeded afresh without sending, then the next new block is sent.
  writeFileSync(file, "{not json");
  await alerts.schedule(target(blocked("t5")));
  assert.equal(posts.length, 3);
  assert.equal(toasts.length, 3);
  await alerts.schedule(target(blocked("t6")));
  assert.equal(posts.length, 4);
  assert.equal(toasts.length, 4);
});

test("the ntfy evidence line keeps only the last segment of an absolute path; the host body keeps the full text", () => {
  // Arrange: a reason carrying a Windows worktree path, a POSIX log path, and "and/or" that is not a path
  const reason = "Session died, see C:\\Users\\me\\wt\\s4\\run.log and /home/me/.orchestrator/logs/a.log and/or retry";

  // Act
  const [event] = alertEvents("industry-parity", story({ status: "blocked", alert: "idle", blocked_reason: reason }), link);

  // Assert
  assert.match(event.body, /C:\\Users\\me\\wt\\s4\\run\.log/);
  assert.equal(event.ntfyBody.split("\n")[1], "it stopped making edits: Session died, see run.log and a.log and/or retry");
  assert.doesNotMatch(event.ntfyBody, /Users|home|\.orchestrator/);
});

test("an ntfy answer of 500 leaves ntfy unrecorded for the key, and the next send retries it", async () => {
  // Arrange: ntfy answers 500 once, the host works
  const posts: string[] = [];
  const toasts: string[] = [];
  let status = 500;
  const alerts = createAlerts({
    file: freshFile(),
    ntfy: () => "https://ntfy.example/topic",
    host: () => true,
    fetch: async (_url, init) => {
      posts.push(String(init?.body));
      return { ok: status < 400, status } as Response;
    },
    notify: (toast) => void toasts.push(toast.key),
  });

  // Act
  await alerts.send(alert);
  status = 200;
  await alerts.send(alert);
  await alerts.send(alert);

  // Assert: ntfy was tried twice (the 500, then the retry), the host once, and nothing after both took it
  assert.equal(posts.length, 2);
  assert.deepEqual(toasts, [alert.key]);
});

test("schedule(targets, breaches) sends a breach event once through the adapters, not again while its key lasts, sends a new key, and seeds silently when the record is missing", async () => {
  // Arrange: a breach producer whose current events we can change, in the shape breachEvents gives (story = the repo path)
  const breach = (since: string): AlertEvent => ({
    key: `/work/repo:cost:${since}`,
    title: "Orchestrator: repo cost per story off target",
    story: "/work/repo",
    body: `repo: cost per story is off target\nControl Room link ${since}`,
    ntfyBody: `repo: cost per story is off target\nControl Room: repo ${since}`,
  });
  let current: AlertEvent[] = [breach("H1")];
  const breaches = async () => current;
  const { alerts, posts, toasts, file } = rig();

  // Act + Assert: no record yet, so the breach counts as told and nothing is sent; the record now exists
  await alerts.schedule([], breaches);
  assert.equal(posts.length + toasts.length, 0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).sent), ["/work/repo"]);

  // The same breach next pass (same streak): still nothing
  await alerts.schedule([], breaches);
  assert.equal(posts.length + toasts.length, 0);

  // A new streak (new key) is sent once through each adapter
  current = [breach("H5")];
  await alerts.schedule([], breaches);
  assert.equal(posts.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(posts[0].body, "repo: cost per story is off target\nControl Room: repo H5");
  assert.equal(toasts[0].key, "/work/repo:cost:H5");

  // And not resent on the next pass while that streak lasts
  await alerts.schedule([], breaches);
  assert.equal(posts.length, 1);
  assert.equal(toasts.length, 1);

  // A producer that throws never rejects the pass, and story alerts in the same pass still go out
  const blocked: AlertStory = { id: "H10", path: "/work/repo/stories/h10.md", meta: { title: "t", status: "blocked", alert: "guardrail", blocked_at: "t1" } };
  await assert.doesNotReject(alerts.schedule([{ slug: "repo", stories: [blocked], link: () => "http://x/y" }], async () => Promise.reject(new Error("boom"))));
  assert.equal(posts.length, 2);
});

test("the first delivery of a story's alert writes one alert line with its key to the initiative's activity", async () => {
  // Arrange: a blocked story under an initiative, and both adapters on.
  const root = mkdtempSync(join(tmpdir(), "alert-line-"));
  const stories = join(root, "init", "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  const path = join(stories, "S1.md");
  writeFileSync(path, "---\nid: S1\n---\n");
  const [event] = alertEvents("init", { id: "S1", path, meta: { status: "blocked", alert: "guardrail", blocked_at: "t1", title: "Demo" } }, "http://link");
  const { alerts } = rig();

  // Act: sent twice; the second send is a repeat of the same key.
  await alerts.send(event);
  await alerts.send(event);

  // Assert
  const lines = storyDecisions(join(root, "init"), "S1");
  assert.deepEqual(lines.map((l) => [l.kind, l.why]), [["alert", "the story is blocked and needs a person"]]);
});

test("the alert line keeps the whole key in its text even when the story path is very long", async () => {
  // Arrange: a story nested deep enough that the key is longer than a decision's why can be.
  const root = join(mkdtempSync(join(tmpdir(), "alert-long-")), "d".repeat(120), "e".repeat(120));
  const stories = join(root, "init", "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  const path = join(stories, "S1.md");
  writeFileSync(path, "---\nid: S1\n---\n");
  const [event] = alertEvents("init", { id: "S1", path, meta: { status: "blocked", alert: "guardrail", blocked_at: "t1-end", title: "Demo" } }, "http://link");
  const { alerts } = rig();

  // Act
  await alerts.send(event);

  // Assert: the line's text still ends with the cause and block time of the key alertEvents sent.
  const [line] = storyDecisions(join(root, "init"), "S1");
  assert.ok(alertKey(path, "guardrail", "t1-end").length > 200);
  assert.ok(line!.text.endsWith(alertKey(path, "guardrail", "t1-end")));
  assert.equal(line!.by, "policy");
});

test("a repo that forbids phone push gets no ntfy post, the host alert goes out once, and a second pass sends nothing", async () => {
  // Arrange: ntfy is on, but the repo's policy says no.
  const { alerts, posts, toasts } = rig({ ntfyAllowed: () => false });

  // Act
  await alerts.send(alert);
  await alerts.send(alert);

  // Assert: the phone got nothing; the host was told exactly once.
  assert.equal(posts.length, 0);
  assert.deepEqual(toasts, [{ title: alert.title, body: alert.body, key: alert.key }]);
});

test("the alert line says the phone push was skipped by the repo's rule", async () => {
  // Arrange
  const root = mkdtempSync(join(tmpdir(), "alert-skip-"));
  const stories = join(root, "init", "phases", "p1", "stories");
  mkdirSync(stories, { recursive: true });
  const path = join(stories, "S1.md");
  writeFileSync(path, "---\nid: S1\n---\n");
  const [event] = alertEvents("init", { id: "S1", path, meta: { status: "blocked", alert: "guardrail", blocked_at: "t1", title: "Demo" } }, "http://link");
  const { alerts } = rig({ ntfyAllowed: () => false });

  // Act
  await alerts.send(event);

  // Assert
  const [line] = storyDecisions(join(root, "init"), "S1");
  assert.match(line.why ?? "", /phone push skipped/);
});
