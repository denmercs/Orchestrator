import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { startConsoleServer } from "./console-server";
import { activityFile, readActivity } from "./activity-log";
import { resolveLanded } from "./landed";
import { resolveAgentLog, resolveStory } from "./story-view";
import { buildBoard } from "./control-room-board";
import { loadControlRoomState } from "./control-room-state";

const FIELD_MARKER = "SECRET-FRONTMATTER-b42c08";
const REASON_MARKER = "SECRET-BLOCKED-REASON-d1e5aa";

const temp: string[] = [];
const stoppers: Array<() => Promise<void> | void> = [];
let repo: string;
let stateFile: string;
let webDir: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "console-secrets-"));
  temp.push(repo);
  stateFile = join(repo, "control-room.json");
  webDir = join(repo, "web");
  mkdirSync(join(webDir, "vendor"), { recursive: true });
  // Stand-ins for the page files (web/ does not exist yet in this story).
  writeFileSync(join(webDir, "index.html"), '<!doctype html><title>Orchestrator</title><script type="module" src="web/app.js"></script>');
  writeFileSync(join(webDir, "app.js"), "export const page = 1;\n");
  writeFileSync(join(webDir, "style.css"), "body{margin:0}\n");
  writeFileSync(join(webDir, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(join(webDir, "vendor", "lib.js"), "export const lib = 1;\n");
  const stories = join(repo, ".harness", "initiatives", "init", "phases", "1-first", "stories");
  mkdirSync(stories, { recursive: true });
  const story = (id: string, fields: Record<string, string>) =>
    writeFileSync(
      join(stories, `${id}.md`),
      `---\n${Object.entries({ id, title: `Title of ${id}`, ...fields }).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\nBody ${FIELD_MARKER}\n`,
    );
  story("S1", { status: "blocked", block_kind: "stuck", blocked_at: "2026-12-01T09:00:00.000Z", blocked_reason: REASON_MARKER, api_token: FIELD_MARKER });
  story("S2", { status: "implementing", step: "implement", round: "1", agent: "agent-s2", secret_note: FIELD_MARKER, blocked_reason: REASON_MARKER });
  story("S3", { status: "awaiting-approval", webhook_url: FIELD_MARKER });
  story("S4", { status: "merged", pr: "9", merged_at: "2026-12-02T00:00:00.000Z", merge_commit: "abcd1234", deploy_key: FIELD_MARKER, blocked_reason: REASON_MARKER });
  // An activity line carrying an extra field the reader does not allow-list.
  writeFileSync(activityFile(join(repo, ".harness", "initiatives", "init")), JSON.stringify({ at: "2026-12-03T00:00:00.000Z", who: "loop", text: "Loop started S4", story: "S4", api_key: FIELD_MARKER }) + "\n");
});

afterEach(async () => {
  while (stoppers.length) await stoppers.pop()!();
});

after(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

function get(port: number, path: string, firstEventOnly = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
        if (firstEventOnly && body.includes("event: board") && body.endsWith("\n\n")) {
          req.destroy();
          resolve(body);
        }
      });
      res.on("end", () => resolve(body));
    });
    req.on("error", (e) => (firstEventOnly ? undefined : reject(e)));
    req.end();
  });
}

const filesUnder = (dir: string, prefix = ""): string[] =>
  readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(dir, join(prefix, e.name)) : [join(prefix, e.name).replaceAll("\\", "/")],
  );

test("no marker from a non-allow-listed story field or a free-text reason reaches any served response", async () => {
  // Arrange: stories holding markers in fields and reasons the board does not allow-list. (Settings never reach this
  // server; index.server.test.ts checks the real wiring.)
  const server = await startConsoleServer({
    port: 0,
    stateFile,
    webDir,
    board: async () =>
      buildBoard({ repos: [repo], connected: true, rows: [], baseCap: 10, adopted: () => false }),
    landed: (params) => resolveLanded({ repos: [repo], numstat: async () => [{ path: "src/a.ts", added: 1, removed: 0 }], liveOf: async () => "unknown", ...params }),
    story: (params) =>
      resolveStory({ repos: [repo], repo: params.repo, initiative: params.initiative, id: params.id, numstat: async () => [{ path: "src/a.ts", added: 1, removed: 0 }], worktreeNumstat: async () => null, live: async () => "unknown", activity: () => [], card: () => null }),
    activity: ({ who, limit }) => readActivity([activityFile(join(repo, ".harness", "initiatives", "init"))], { who, limit }),
    agentLog: (params) => resolveAgentLog({ repos: [repo], repo: params.repo, initiative: params.initiative, story: params.story, tail: async () => ({ entries: [{ item: { type: "assistant_message", text: "Agent log line S2", api_key: FIELD_MARKER }, timestamp: "2026-12-03T00:00:00.000Z" }], error: null }) }),
    act: async () => ({ ok: true, error: null, state: null, agentId: null, undo: null, confirm: null }),
  });
  stoppers.push(() => server.stop());
  const token = loadControlRoomState(stateFile).token;
  const base = `/${token}/`;

  // Act: every route that serves content.
  const responses: Record<string, string> = {
    root: await get(server.port, base),
    board: await get(server.port, `${base}api/board`),
    events: await get(server.port, `${base}api/events`, true),
    landed: await get(server.port, `${base}api/landed`),
    activity: await get(server.port, `${base}api/activity`),
    story: await get(server.port, `${base}api/story/S4?repo=${encodeURIComponent(repo)}&initiative=init`),
    openStory: await get(server.port, `${base}api/story/S2?repo=${encodeURIComponent(repo)}&initiative=init`),
    agentLog: await get(server.port, `${base}api/agent-log?repo=${encodeURIComponent(repo)}&initiative=init&story=S2`),
  };
  for (const file of filesUnder(webDir)) responses[`web/${file}`] = await get(server.port, `${base}web/${file}`);

  // Assert: the board really carries the stories (so the check is not vacuous), and no marker appears anywhere.
  assert.match(responses.board, /Title of S1/);
  assert.match(responses.events, /Title of S1/);
  assert.match(responses.landed, /Title of S4/);
  assert.match(responses.activity, /Loop started S4/);
  assert.match(responses.story, /Title of S4/);
  assert.match(responses.openStory, /Title of S2/);
  assert.match(responses.agentLog, /Agent log line S2/);
  assert.ok(Object.keys(responses).length >= 10, "root, board, events, landed, activity and every web file were fetched");
  for (const [name, body] of Object.entries(responses)) {
    for (const marker of [FIELD_MARKER, REASON_MARKER]) {
      assert.ok(!body.includes(marker), `${name} leaked ${marker}`);
    }
  }
  assert.ok(readFileSync(join(webDir, "app.js"), "utf8").length > 0);
});
