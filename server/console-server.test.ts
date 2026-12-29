import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BoardView, LiveStatus, RepoTargetsView } from "../shared/control-room";
import { appendActivity, readActivity } from "./activity-log";
import { startConsoleServer, type ConsoleServerOptions } from "./console-server";
import { safeRead } from "./coverage-reader";
import { createRerunRegistry } from "./coverage-rerun";
import { serveCoverage, startRerun } from "./coverage-snapshot";
import { MAX_BODY_BYTES } from "./console-security";
import { loadControlRoomState } from "./control-room-state";
import { dispatch, pluginOnlyContext } from "./control-actions";
import { resolveLanded } from "./landed";
import { resolveStory } from "./story-view";
import { withBoardSettings, withControlRoomSettings } from "./control-room-wiring";
import { writeFrontmatter } from "./harness-layout";
import type { GatePort } from "./gate-actions";
import type { LoopControlPort } from "./loop-control-actions";

const temp: string[] = [];
const stoppers: Array<() => Promise<void> | void> = [];
let dir: string;
let stateFile: string;
let webDir: string;
let storyFile: string;
let acted: unknown[];

const board = { initiatives: [], phases: [], cards: [], running: [], live: null } as unknown as BoardView;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "console-server-"));
  temp.push(dir);
  stateFile = join(dir, "control-room.json");
  webDir = join(dir, "web");
  mkdirSync(webDir);
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Orchestrator</title>");
  writeFileSync(join(webDir, "app.js"), "export const page = 1;\n");
  writeFileSync(join(webDir, "secret.json"), '{"secret":true}');
  writeFileSync(join(dir, "package.json"), '{"name":"outside"}');
  storyFile = join(dir, "V1.md");
  writeFileSync(storyFile, "---\nstatus: blocked\n---\n");
  acted = [];
});

afterEach(async () => {
  while (stoppers.length) await stoppers.pop()!();
});

after(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

async function start(
  port = 0,
  wired: { live?: () => LiveStatus | Promise<LiveStatus>; coverage?: ConsoleServerOptions["coverage"]; activity?: ConsoleServerOptions["activity"]; landed?: ConsoleServerOptions["landed"]; targets?: ConsoleServerOptions["targets"]; story?: ConsoleServerOptions["story"]; agentLog?: ConsoleServerOptions["agentLog"]; act?: ConsoleServerOptions["act"] } = {},
) {
  const { live, coverage, activity, landed, targets, story, agentLog } = wired;
  const server = await startConsoleServer({
    port,
    coverage,
    activity,
    landed,
    targets,
    story,
    agentLog,
    stateFile,
    webDir,
    board: async () => board,
    live,
    act:
      wired.act ??
      (async (input) => {
        acted.push(input);
        return { ok: true, error: null, state: null, agentId: null, undo: null, confirm: null };
      }),
  });
  stoppers.push(() => server.stop());
  return server;
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

// Raw http so the test can set Host and Origin and keep `..` in the path.
function send(
  server: { port: number },
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: server.port,
        path,
        method: opts.method ?? "GET",
        headers: { host: `127.0.0.1:${server.port}`, ...opts.headers },
        // A fresh socket per request: a pooled keep-alive socket can outlive stop() and end in a hang-up instead of ECONNREFUSED.
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

const tokenOf = () => loadControlRoomState(stateFile).token;

test("the token root and a story deep link serve index.html", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  // Act
  const root = await send(server, `/${token}/`);
  const deep = await send(server, `/${token}/story/V1`);
  // Assert
  for (const reply of [root, deep]) {
    assert.equal(reply.status, 200);
    assert.match(String(reply.headers["content-type"]), /text\/html/);
    assert.match(reply.body, /<title>Orchestrator<\/title>/);
    assert.match(String(reply.headers["content-security-policy"]), /default-src 'self'/);
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
  }
  assert.equal(server.url, `http://127.0.0.1:${server.port}/${token}/`);
});

test("web files are served only for allowed extensions inside the web folder", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  // Act
  const app = await send(server, `/${token}/web/app.js`);
  const json = await send(server, `/${token}/web/secret.json`);
  const escaped = await send(server, `/${token}/web/../package.json`);
  const encoded = await send(server, `/${token}/web/..%2Fpackage.json`);
  const missing = await send(server, `/${token}/web/nope.js`);
  // Assert
  assert.equal(app.status, 200);
  assert.match(String(app.headers["content-type"]), /javascript/);
  assert.equal(app.body, readFileSync(join(webDir, "app.js"), "utf8"));
  for (const refused of [json, escaped, encoded, missing]) {
    assert.equal(refused.status, 404);
    assert.equal(refused.body, "");
    assert.doesNotMatch(refused.body, /secret|outside/);
  }
});

test("api/board answers JSON that is never cached", async () => {
  // Arrange
  const server = await start();
  // Act
  const reply = await send(server, `/${tokenOf()}/api/board`);
  // Assert
  assert.equal(reply.status, 200);
  assert.match(String(reply.headers["content-type"]), /application\/json/);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(reply.body), board);
});

test("api/live answers the injected plugin status, never cached, and a wrong token gets a bare 404", async () => {
  // Arrange: a plugin that is behind, injected (async) the way index.server.ts will
  const status: LiveStatus = {
    state: "behind", loaded: "abc123", behind: 2, notLive: ["V1"], reloadNeeded: false, reason: null,
    head: "abc123", branch: "main", clean: true, defaultBranch: "main", originHead: "def456", ahead: 0, fetchedAt: null,
    stories: [{ id: "V1", state: "not-live", reason: null }],
  };
  const server = await start(0, { live: async () => status });
  // Act
  const reply = await send(server, `/${tokenOf()}/api/live`);
  const wrongToken = await send(server, `/${"0".repeat(48)}/api/live`);
  // Assert: the payload comes back whole; a wrong token learns nothing
  assert.equal(reply.status, 200);
  assert.match(String(reply.headers["content-type"]), /application\/json/);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(reply.body), status);
  assert.equal(wrongToken.status, 404);
  assert.equal(wrongToken.body, "");
});

test("api/coverage and api/coverage/file answer the injected read's JSON, and a path outside the checkout comes back as its refusal", async () => {
  // Arrange: the injected read is the real safeRead over the temp dir, so the refusal is the reader's own, not a stub's.
  const calls: Array<{ route: string; params: Record<string, string> }> = [];
  const server = await start(0, {
    coverage: async (route, params) => {
      calls.push({ route, params });
      return route === "summary" ? { files: ["a.ts"], base: params.base ?? null } : safeRead(dir, params.path ?? "");
    },
  });
  const token = tokenOf();
  // Act
  const summary = await send(server, `/${token}/api/coverage?base=main`);
  const file = await send(server, `/${token}/api/coverage/file?path=V1.md`);
  const escaped = await send(server, `/${token}/api/coverage/file?path=../..`);
  // Assert
  assert.equal(summary.status, 200);
  assert.match(String(summary.headers["content-type"]), /application\/json/);
  assert.equal(summary.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(summary.body), { files: ["a.ts"], base: "main" });
  assert.deepEqual(JSON.parse(file.body), { text: readFileSync(storyFile, "utf8") });
  assert.equal(escaped.status, 200);
  assert.deepEqual(JSON.parse(escaped.body), { reason: "path is outside the checkout" });
  assert.deepEqual(calls.map((c) => c.route), ["summary", "file", "file"]);
  assert.equal(calls[2].params.path, "../..");
});

test("api/activity?who=loop answers only loop entries, newest first, at most 500, and is a 404 without the option", async () => {
  // Arrange: real activity files, so the filter and the cap are the reader's own. 600 loop lines plus one "you" line.
  const file = join(dir, "activity.jsonl");
  for (let i = 0; i < 600; i++) {
    appendActivity(dir, { at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), who: "loop", text: `Loop step ${i}`, story: "V1" });
  }
  appendActivity(dir, { at: new Date(Date.UTC(2026, 0, 2)).toISOString(), who: "you", text: "You retried V1", story: "V1" });
  const server = await start(0, { activity: ({ who, limit }) => readActivity([file], { who, limit }) });
  const bare = await start();
  const token = tokenOf();
  // Act
  const loop = await send(server, `/${token}/api/activity?who=loop`);
  const everyone = await send(server, `/${token}/api/activity`);
  const unwired = await send(bare, `/${tokenOf()}/api/activity?who=loop`);
  // Assert
  assert.equal(loop.status, 200);
  assert.match(String(loop.headers["content-type"]), /application\/json/);
  assert.equal(loop.headers["cache-control"], "no-store");
  const entries = JSON.parse(loop.body) as Array<{ who: string; text: string }>;
  assert.equal(entries.length, 500);
  assert.ok(entries.every((entry) => entry.who === "loop"));
  assert.equal(entries[0].text, "Loop step 599");
  assert.equal(entries[499].text, "Loop step 100");
  assert.equal((JSON.parse(everyone.body) as Array<{ text: string }>)[0].text, "You retried V1");
  assert.equal(unwired.status, 404);
  assert.equal(unwired.body, "");
});

test("api/coverage is a 404 when no coverage read is wired", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  // Act
  const summary = await send(server, `/${token}/api/coverage`);
  const file = await send(server, `/${token}/api/coverage/file?path=V1.md`);
  // Assert
  for (const reply of [summary, file]) {
    assert.equal(reply.status, 404);
    assert.equal(reply.body, "");
    assert.equal(reply.headers["cache-control"], "no-store");
  }
});

test("a wrong token, Host, Origin, content type or an oversized body is refused and nothing changes", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  const before = readFileSync(storyFile, "utf8");
  const origin = `http://127.0.0.1:${server.port}`;
  const json = { "content-type": "application/json", origin };
  const body = JSON.stringify({ repo: dir, initiative: "i", storyId: "V1" });
  // Act
  const replies = {
    wrongToken: await send(server, `/${"0".repeat(48)}/api/board`),
    wrongHost: await send(server, `/${token}/api/board`, { headers: { host: "evil.example" } }),
    foreignOrigin: await send(server, `/${token}/api/act/retry`, {
      method: "POST",
      headers: { ...json, origin: "http://evil.example" },
      body,
    }),
    noOrigin: await send(server, `/${token}/api/act/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    form: await send(server, `/${token}/api/act/retry`, {
      method: "POST",
      headers: { ...json, "content-type": "application/x-www-form-urlencoded" },
      body,
    }),
    big: await send(server, `/${token}/api/act/retry`, {
      method: "POST",
      headers: json,
      body: "x".repeat(MAX_BODY_BYTES + 1),
    }),
    options: await send(server, `/${token}/api/board`, { method: "OPTIONS" }),
  };
  // Assert
  for (const [name, reply] of Object.entries(replies)) {
    assert.ok([403, 404, 413, 415].includes(reply.status), `${name} answered ${reply.status}`);
    assert.doesNotMatch(reply.body, /status|cards/, name);
  }
  assert.equal(replies.wrongToken.status, 404);
  assert.equal(replies.wrongHost.status, 404);
  assert.deepEqual(acted, []);
  assert.equal(readFileSync(storyFile, "utf8"), before);
});

test("api/ errors are never cached either: an oversized body and an unknown api route", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  const origin = `http://127.0.0.1:${server.port}`;
  // Act
  const big = await send(server, `/${token}/api/act/retry`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: "x".repeat(MAX_BODY_BYTES + 1),
  });
  const unknown = await send(server, `/${token}/api/nothing`);
  // Assert
  assert.equal(big.status, 413);
  assert.equal(big.headers["cache-control"], "no-store");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers["cache-control"], "no-store");
});

test("no response carries an access-control header", async () => {
  // Arrange
  const server = await start();
  const token = tokenOf();
  const origin = `http://127.0.0.1:${server.port}`;
  // Act
  const replies = [
    await send(server, `/${token}/api/board`, { headers: { origin } }),
    await send(server, `/${token}/`),
    await send(server, `/${token}/web/app.js`),
    await send(server, `/${"0".repeat(48)}/`),
    await send(server, `/${token}/api/board`, { method: "OPTIONS", headers: { origin } }),
  ];
  // Assert
  assert.equal(replies[0].status, 200);
  for (const reply of replies) {
    assert.deepEqual(Object.keys(reply.headers).filter((h) => h.startsWith("access-control-")), []);
  }
});

test("a taken preferred port moves the server elsewhere and remembers it; a restart keeps the URL", async () => {
  // Arrange: occupy a port on loopback
  const blocker: Server = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  stoppers.push(() => new Promise((resolve) => blocker.close(() => resolve())));
  const taken = (blocker.address() as { port: number }).port;
  // Act
  const first = await start(taken);
  const saved = loadControlRoomState(stateFile).port;
  await first.stop();
  const second = await start(saved);
  // Assert
  assert.notEqual(first.port, taken);
  assert.equal(saved, first.port);
  assert.equal(second.url, first.url);
  assert.equal((await send(second, `/${tokenOf()}/api/board`)).status, 200);
});

test("stop() closes the port", async () => {
  // Arrange
  const server = await start();
  const url = `/${tokenOf()}/api/board`;
  assert.equal((await send(server, url)).status, 200);
  // Act
  await server.stop();
  // Assert
  await assert.rejects(send(server, url), /ECONNREFUSED/);
});

test("retry through POST api/act and through the RPC's dispatch call give the same ActResult, and a refusal carries the state", async () => {
  // Arrange: an implementing story behind a fake port, wired the way the RPC handler wires dispatch.
  const calls: string[] = [];
  const port = {
    story: async () => ({ status: "implementing", agent: "a1", waitingOn: null }),
    session: async () => "open",
    send: async () => void calls.push("send"),
    startFresh: async () => ({ ok: true, error: null, agentId: "a2" }),
    reopen: async () => void calls.push("reopen"),
    retryStep: async () => ({ ok: true, error: null, agentId: "a2" }),
    closedPr: async () => null,
    raiseCap: async () => void calls.push("raiseCap"),
    leaveStopped: async () => void calls.push("leave"),
    stepRunning: async () => false,
  } as unknown as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => true, activityFile: join(dir, "activity.jsonl") };
  const ref = { repo: dir, initiative: "i", storyId: "V1" };
  const server = await startConsoleServer({
    port: 0,
    stateFile,
    webDir,
    board: async () => board,
    act: (input) => dispatch(input, ctx),
  });
  stoppers.push(() => server.stop());
  const token = tokenOf();
  const post = (name: string, body: string) =>
    send(server, `/${token}/api/act/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${server.port}` },
      body,
    });
  // Act
  const viaRoute = await post("retry", JSON.stringify(ref));
  const viaRpc = await dispatch({ action: "retry", ...ref }, ctx);
  const unknown = await post("explode", JSON.stringify(ref));
  const malformed = await post("retry", "{not json");
  // Assert
  assert.equal(viaRoute.status, 200);
  assert.deepEqual(JSON.parse(viaRoute.body), viaRpc);
  assert.equal(viaRpc.ok, false);
  assert.match(viaRpc.error ?? "", /implementing/);
  assert.deepEqual(viaRpc.state, { storyId: "V1", status: "implementing", blockKind: "" });
  assert.equal(unknown.status, 404);
  assert.equal(malformed.status, 400);
  assert.deepEqual(calls, []);
});

test("resume-paused through POST api/act answers the hold-window confirm, then runs once confirmed", async () => {
  // Arrange: a paused story inside the hold window behind a fake port.
  const calls: string[] = [];
  const port = {
    story: async () => ({ status: "todo", agent: null, waitingOn: null, pausedUntil: new Date(Date.now() - 60_000).toISOString() }),
    clearPause: async () => {
      calls.push("clearPause");
      return { error: null };
    },
  } as unknown as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => true, holdWindow: true, activityFile: join(dir, "activity.jsonl") };
  const ref = { repo: dir, initiative: "i", storyId: "V1" };
  const server = await startConsoleServer({ port: 0, stateFile, webDir, board: async () => board, act: (input) => dispatch(input, ctx) });
  stoppers.push(() => server.stop());
  const token = tokenOf();
  const post = (body: object) =>
    send(server, `/${token}/api/act/resume-paused`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${server.port}` },
      body: JSON.stringify(body),
    });
  // Act
  const asked = await post(ref);
  const confirmed = await post({ ...ref, confirmed: true });
  // Assert
  assert.equal(asked.status, 200);
  assert.equal(JSON.parse(asked.body).error, "confirm");
  assert.deepEqual(JSON.parse(asked.body).confirm, { kind: "hold", message: "This overrides the hold window for this story only.", stories: [] });
  assert.equal(JSON.parse(confirmed.body).ok, true);
  assert.deepEqual(calls, ["clearPause"]);
});

test("raise-cap through POST api/act asks to confirm, the confirmed repost writes the cap, and auto-confirm comes from the state file", async () => {
  // Arrange: a cost-capped story on disk behind a fake port, wired through the same settings helper the plugin uses.
  const capped = join(dir, "V2.md");
  writeFileSync(capped, "---\nstatus: blocked\ncost_cap_usd: 5\n---\n");
  const port = {
    story: async () => ({ status: "blocked", blockKind: "cost-cap", agent: null, title: "Capped" }),
    capInfo: async () => ({ capUsd: 5, baseUsd: 5 }),
    adopted: async () => false,
    stepRunning: async () => false,
    raiseCapTo: async (_ref: unknown, usd: number) => {
      writeFrontmatter(capped, { cost_cap_usd: usd });
      return { error: null };
    },
  } as unknown as GatePort;
  const base = { port, loop: {} as LoopControlPort, connected: async () => true, activityFile: join(dir, "activity.jsonl") };
  const server = await startConsoleServer({
    port: 0,
    stateFile,
    webDir,
    board: async () => withBoardSettings(board, stateFile),
    act: (input) => dispatch(input, withControlRoomSettings(base, stateFile)),
  });
  stoppers.push(() => server.stop());
  const token = tokenOf();
  const post = (name: string, body: object) =>
    send(server, `/${token}/api/act/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${server.port}` },
      body: JSON.stringify(body),
    });
  const served = async () => JSON.parse((await send(server, `/${token}/api/board`)).body) as BoardView;
  const ref = { repo: dir, initiative: "i", storyId: "V2" };
  // Act
  const asked = JSON.parse((await post("raise-cap", ref)).body);
  const capAfterAsk = readFileSync(capped, "utf8");
  const boardBefore = await served();
  const turnedOn = JSON.parse((await post("set-auto-confirm", { kind: "cap", on: true })).body);
  const boardAfter = await served();
  const confirmed = JSON.parse((await post("raise-cap", { ...ref, confirmed: true })).body);
  // Assert
  assert.equal(asked.error, "confirm");
  assert.deepEqual(asked.confirm, { kind: "cap", story: { storyId: "V2", title: "Capped" }, fromUsd: 5, toUsd: 10 });
  assert.match(capAfterAsk, /cost_cap_usd: 5\b/);
  assert.deepEqual(boardBefore.autoConfirm, { cap: false, round: false, parallel: false });
  assert.equal(turnedOn.ok, true);
  assert.equal(loadControlRoomState(stateFile).autoConfirm.cap, true);
  assert.deepEqual(boardAfter.autoConfirm, { cap: true, round: false, parallel: false });
  assert.equal(confirmed.ok, true);
  assert.match(readFileSync(capped, "utf8"), /cost_cap_usd: 10\b/);
  // With the switch on, a plain repost needs no confirm.
  assert.equal(JSON.parse((await post("raise-cap", { ...ref, capUsd: 15 })).body).ok, true);
  assert.match(readFileSync(capped, "utf8"), /cost_cap_usd: 15\b/);
});

test("merge through POST api/act answers the PR confirm, then the confirmed post with the head merges through the port", async () => {
  // Arrange: a ready-to-merge story behind a fake port that records the head it is asked to merge.
  const calls: string[] = [];
  const port = {
    story: async () => ({ status: "pr-open", agent: null, waitingOn: null, title: "Demo story", pr: "7" }),
    mergeInfo: async () => ({ pr: 7, url: "https://example.test/pull/7", headSha: "abc123", ci: "green", verify: null }),
    merge: async (_ref: unknown, headSha: string) => {
      calls.push(`merge:${headSha}`);
      return { error: null };
    },
  } as unknown as GatePort;
  const ctx = { port, loop: {} as LoopControlPort, connected: async () => true, activityFile: join(dir, "activity.jsonl") };
  const server = await startConsoleServer({ port: 0, stateFile, webDir, board: async () => board, act: (input) => dispatch(input, ctx) });
  stoppers.push(() => server.stop());
  const token = tokenOf();
  const post = (body: object) =>
    send(server, `/${token}/api/act/merge`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${server.port}` },
      body: JSON.stringify(body),
    });
  const ref = { repo: dir, initiative: "i", storyId: "V1" };
  // Act
  const asked = JSON.parse((await post(ref)).body);
  const callsAfterAsk = [...calls];
  const confirmed = JSON.parse((await post({ ...ref, confirmed: true, headSha: asked.confirm.headSha })).body);
  // Assert
  assert.equal(asked.error, "confirm");
  assert.deepEqual(asked.confirm, { kind: "merge", story: { storyId: "V1", title: "Demo story" }, pr: 7, headSha: "abc123", ci: "green", verify: null });
  assert.deepEqual(callsAfterAsk, []);
  assert.equal(confirmed.ok, true);
  assert.deepEqual(calls, ["merge:abc123"]);
});

test("api/landed answers the filtered rows, ignores a repo that is not listed, and is a 404 without the option", async () => {
  // Arrange: one listed repo with two merged stories in two phases, and a second repo that is not listed
  const repo = join(dir, "listed");
  const other = join(dir, "unlisted");
  const addStory = (root: string, phase: string, id: string) => {
    const stories = join(root, ".harness", "initiatives", "alpha", "phases", phase, "stories");
    mkdirSync(stories, { recursive: true });
    writeFileSync(join(stories, `${id}.md`), `---\nid: ${id}\ntitle: Title of ${id}\nstatus: merged\nmerged_at: 2026-01-01T00:00:00.000Z\n---\n`);
  };
  addStory(repo, "4-control-room", "H6");
  addStory(repo, "3-other", "H5");
  addStory(other, "4-control-room", "Z9");
  const landedOf = (params: Record<string, string>) =>
    resolveLanded({ repos: [repo], numstat: async () => null, liveOf: async () => "unknown", ...params });
  const server = await start(0, { landed: landedOf });
  const bare = await start();
  const token = tokenOf();
  // Act
  const filtered = await send(server, `/${token}/api/landed?q=H6&phase=4-control-room`);
  const stranger = await send(server, `/${token}/api/landed?repo=${encodeURIComponent(other)}&phase=4-control-room`);
  const unwired = await send(bare, `/${tokenOf()}/api/landed?q=H6`);
  // Assert
  assert.equal(filtered.status, 200);
  assert.match(String(filtered.headers["content-type"]), /application\/json/);
  assert.equal(filtered.headers["cache-control"], "no-store");
  assert.deepEqual((JSON.parse(filtered.body) as Array<{ id: string }>).map((r) => r.id), ["H6"]);
  // The unlisted repo is ignored, so the listed repo's rows for the phase come back and Z9 never does
  assert.deepEqual((JSON.parse(stranger.body) as Array<{ id: string }>).map((r) => r.id), ["H6"]);
  assert.equal(unwired.status, 404);
  assert.equal(unwired.body, "");
});

test("api/targets?repo= answers each metric's target and actual, and is a 404 without the option", async () => {
  // Arrange: a read that reports the view for the repo it was asked about
  const view: RepoTargetsView = {
    cost: { target: 1.5, actual: 2.25, breach: null },
    cycleMinutes: { target: 12, actual: 30, breach: { since: "S3", stories: ["S3", "S4", "S5"], actuals: [30, 31, 32] } },
    errorRate: { target: null, actual: 0.1, breach: null },
    stuckRate: { target: 0.05, actual: 0, breach: null },
    completion: { target: 0.9, actual: 1, breach: null },
  };
  const asked: string[] = [];
  const server = await start(0, { targets: async (repo) => {
    asked.push(repo);
    return view;
  } });
  const bare = await start();
  const token = tokenOf();
  // Act
  const res = await send(server, `/${token}/api/targets?repo=${encodeURIComponent("/some/repo")}`);
  const unwired = await send(bare, `/${tokenOf()}/api/targets?repo=x`);
  // Assert
  assert.equal(res.status, 200);
  assert.match(String(res.headers["content-type"]), /application\/json/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(res.body), view);
  assert.deepEqual(asked, ["/some/repo"]);
  assert.equal(unwired.status, 404);
  assert.equal(unwired.body, "");
});

test("api/story/<id> answers the StoryView, says notFound for an unknown id, refuses non-plain names, and is a 404 without the option", async () => {
  // Arrange: one listed repo with a merged story
  const repo = join(dir, "listed-story");
  const stories = join(repo, ".harness", "initiatives", "alpha", "phases", "1-first", "stories");
  mkdirSync(stories, { recursive: true });
  writeFileSync(join(stories, "V1.md"), "---\nid: V1\ntitle: Title of V1\nstatus: merged\npr: 12\nmerge_commit: abcd1234\nmerged_at: 2026-01-01T00:00:00.000Z\n---\n");
  const storyOf = (params: Record<string, string>) =>
    resolveStory({
      repos: [repo],
      repo: params.repo,
      initiative: params.initiative,
      id: params.id,
      numstat: async () => [{ path: "src/a.ts", added: 3, removed: 1 }],
      worktreeNumstat: async () => null,
      live: async () => "live",
      activity: () => [],
      card: () => null,
    });
  const server = await start(0, { story: storyOf });
  const bare = await start();
  const token = tokenOf();
  const q = `repo=${encodeURIComponent(repo)}&initiative=alpha`;
  // Act
  const found = await send(server, `/${token}/api/story/V1?${q}`);
  const unknown = await send(server, `/${token}/api/story/V99?${q}`);
  const badId = await send(server, `/${token}/api/story/${encodeURIComponent("../x")}?${q}`);
  const badInitiative = await send(server, `/${token}/api/story/V1?repo=${encodeURIComponent(repo)}&initiative=${encodeURIComponent("../alpha")}`);
  const unlisted = await send(server, `/${token}/api/story/V1?repo=${encodeURIComponent(dir)}&initiative=alpha`);
  const unwired = await send(bare, `/${tokenOf()}/api/story/V1?${q}`);
  // Assert
  assert.equal(found.status, 200);
  assert.match(String(found.headers["content-type"]), /application\/json/);
  assert.equal(found.headers["cache-control"], "no-store");
  const view = JSON.parse(found.body);
  assert.equal(view.header.title, "Title of V1");
  assert.deepEqual(view.files, [{ path: "src/a.ts", added: 3, removed: 1, untested: null, pct: null }]);
  assert.deepEqual(JSON.parse(unknown.body), { notFound: "V99 isn't in this initiative" });
  for (const refused of [badId, badInitiative, unlisted]) assert.ok(refused.status >= 400 && refused.status < 500, `refused with ${refused.status}`);
  assert.equal(unwired.status, 404);
});

test("api/agent-log answers the story's log from the injected reader, refuses a request with no story, and is a 404 without the option", async () => {
  // Arrange
  const asked: Array<Record<string, string>> = [];
  const server = await start(0, {
    agentLog: async (params) => {
      asked.push(params);
      return params.story ? { text: "10:00:00 hello", disabled: null } : null;
    },
  });
  const bare = await start();
  const token = tokenOf();
  // Act
  const found = await send(server, `/${token}/api/agent-log?repo=r&initiative=alpha&story=V1&agentId=evil`);
  const refused = await send(server, `/${token}/api/agent-log?repo=r&initiative=alpha`);
  const unwired = await send(bare, `/${tokenOf()}/api/agent-log?story=V1`);
  // Assert
  assert.equal(found.status, 200);
  assert.match(String(found.headers["content-type"]), /application\/json/);
  assert.equal(found.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(found.body), { text: "10:00:00 hello", disabled: null });
  assert.equal(asked[0].story, "V1");
  assert.equal(refused.status, 400);
  assert.equal(unwired.status, 404);
});

test("api/coverage?scope=&layer=&sort= answers the page view with those filters, and an unknown value falls back to the default", async () => {
  // Arrange: the real route behind the server; the temp dir has no test map, so the view says so
  const server = await start(0, { coverage: (route, params) => serveCoverage({ repos: [dir], route, params }) });
  const token = tokenOf();
  const repo = encodeURIComponent(dir);
  // Act
  const reply = await send(server, `/${token}/api/coverage?repo=${repo}&scope=changed&layer=unit&sort=pct`);
  const odd = await send(server, `/${token}/api/coverage?repo=${repo}&scope=bogus`);
  // Assert
  assert.equal(reply.status, 200);
  const view = JSON.parse(reply.body) as { state: string; message: string; filters: unknown; rows: unknown[] };
  assert.equal(view.state, "no-map");
  assert.equal(view.message, "No test map in this checkout yet");
  assert.deepEqual(view.filters, { scope: "changed", layer: "unit", sort: "pct" });
  assert.deepEqual(view.rows, []);
  assert.deepEqual((JSON.parse(odd.body) as { filters: unknown }).filters, { scope: "all", layer: "both", sort: "untested-changed" });
});

test("POST api/act/rerun-tests starts one background run without Paseo; api/coverage then says running, and a second post is refused", async () => {
  // Arrange: a repo whose package.json has a testorch script, a fake spawn that never exits, and the real routes and dispatcher
  const repo = mkdtempSync(join(tmpdir(), "rerun-http-"));
  temp.push(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { testorch: "x" } }));
  const spawned: string[][] = [];
  const registry = createRerunRegistry({ spawn: (_cmd, args) => {
    spawned.push(args);
    return { on: () => undefined };
  } });
  const ctx = { ...pluginOnlyContext({ connected: async () => false }), rerun: { start: (r: { repo: string; initiative?: string; storyId?: string }) => startRerun({ repos: [repo], registry, ...r }) } };
  const server = await start(0, {
    coverage: (route, params) => serveCoverage({ repos: [repo], route, params, registry }),
    act: (input) => dispatch(input, ctx),
  });
  const token = tokenOf();
  const post = () => send(server, `/${token}/api/act/rerun-tests`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${server.port}` }, body: JSON.stringify({ repo }) });
  // Act
  const first = JSON.parse((await post()).body) as { ok: boolean; error: string | null };
  const second = JSON.parse((await post()).body) as { ok: boolean; error: string | null };
  const view = JSON.parse((await send(server, `/${token}/api/coverage?repo=${encodeURIComponent(repo)}`)).body) as { header: string; rerun: { state: string; disabled: string | null } };
  // Assert: one run started with the base; the second post is refused; the page view shows it running
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /already running/);
  assert.deepEqual(spawned, [["run", "testorch", "--", "test", "--base", "origin/main"]]);
  assert.equal(view.rerun.state, "running");
  assert.equal(view.header, "Running tests…");
});

test("api/targets?repo= is a 404 when the read refuses the repo", async () => {
  const server = await start(0, { targets: async () => null });
  const res = await send(server, `/${tokenOf()}/api/targets?repo=${encodeURIComponent("/stranger")}`);
  assert.equal(res.status, 404);
  assert.equal(res.body, "");
});
