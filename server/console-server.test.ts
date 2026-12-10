import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BoardView, LiveStatus } from "../shared/control-room";
import { startConsoleServer, type ConsoleServerOptions } from "./console-server";
import { safeRead } from "./coverage-reader";
import { MAX_BODY_BYTES } from "./console-security";
import { loadControlRoomState } from "./control-room-state";
import { dispatch } from "./control-actions";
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
  wired: { live?: () => LiveStatus | Promise<LiveStatus>; coverage?: ConsoleServerOptions["coverage"] } = {},
) {
  const { live, coverage } = wired;
  const server = await startConsoleServer({
    port,
    coverage,
    stateFile,
    webDir,
    board: async () => board,
    live,
    act: async (input) => {
      acted.push(input);
      return { ok: true, error: null, state: null, agentId: null, undo: null, confirm: null };
    },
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
  const escape = await send(server, `/${token}/web/../package.json`);
  const encoded = await send(server, `/${token}/web/..%2Fpackage.json`);
  const missing = await send(server, `/${token}/web/nope.js`);
  // Assert
  assert.equal(app.status, 200);
  assert.match(String(app.headers["content-type"]), /javascript/);
  assert.equal(app.body, readFileSync(join(webDir, "app.js"), "utf8"));
  for (const refused of [json, escape, encoded, missing]) {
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
  const escape = await send(server, `/${token}/api/coverage/file?path=../..`);
  // Assert
  assert.equal(summary.status, 200);
  assert.match(String(summary.headers["content-type"]), /application\/json/);
  assert.equal(summary.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(summary.body), { files: ["a.ts"], base: "main" });
  assert.deepEqual(JSON.parse(file.body), { text: readFileSync(storyFile, "utf8") });
  assert.equal(escape.status, 200);
  assert.deepEqual(JSON.parse(escape.body), { reason: "path is outside the checkout" });
  assert.deepEqual(calls.map((c) => c.route), ["summary", "file", "file"]);
  assert.equal(calls[2].params.path, "../..");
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
    clearPause: async () => (calls.push("clearPause"), { error: null }),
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
    raiseCapTo: async (_ref: unknown, usd: number) => (writeFrontmatter(capped, { cost_cap_usd: usd }), { error: null }),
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
    mergeInfo: async () => ({ pr: 7, url: "https://example.test/pull/7", headSha: "abc123", ci: "green" }),
    merge: async (_ref: unknown, headSha: string) => (calls.push(`merge:${headSha}`), { error: null }),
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
  assert.deepEqual(asked.confirm, { kind: "merge", story: { storyId: "V1", title: "Demo story" }, pr: 7, headSha: "abc123", ci: "green" });
  assert.deepEqual(callsAfterAsk, []);
  assert.equal(confirmed.ok, true);
  assert.deepEqual(calls, ["merge:abc123"]);
});
