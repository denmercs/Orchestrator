import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { BoardView } from "../shared/control-room";
import { startConsoleServer } from "./console-server";
import { loadControlRoomState } from "./control-room-state";

const POLL_MS = 40;
const temp: string[] = [];
const stoppers: Array<() => Promise<void> | void> = [];
let stateFile: string;
let builds: number;
let generation: number;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "console-sse-"));
  temp.push(dir);
  stateFile = join(dir, "control-room.json");
  const webDir = join(dir, "web");
  mkdirSync(webDir);
  writeFileSync(join(webDir, "index.html"), "<title>Orchestrator</title>");
  builds = 0;
  generation = 0;
});

afterEach(async () => {
  while (stoppers.length) await stoppers.pop()!();
});

after(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

async function start(extra: { pingMs?: number } = {}) {
  const dir = join(stateFile, "..");
  const server = await startConsoleServer({
    port: 0,
    stateFile,
    webDir: join(dir, "web"),
    pollMs: POLL_MS,
    ...extra,
    board: async () => {
      builds += 1;
      return { initiatives: [], phases: [], cards: [], running: [], live: null, generation } as unknown as BoardView;
    },
    act: async () => {
      generation += 1; // the action changes what the board shows
      return { ok: true, error: null, state: null, agentId: null, undo: null, confirm: null };
    },
  });
  stoppers.push(() => server.stop());
  return server;
}

// An open event stream: the head, plus the text received so far.
function connect(port: number, path: string) {
  let text = "";
  let req!: ClientRequest;
  const waiters: Array<() => void> = [];
  const head = new Promise<IncomingMessage>((resolve, reject) => {
    req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        text += chunk;
        waiters.splice(0).forEach((w) => { w(); });
      });
      resolve(res);
    });
    req.on("error", reject);
    req.end();
  });
  const until = (done: (text: string) => boolean, ms = 3000) =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(text)}`)), ms);
      const check = () => {
        if (done(text)) {
          clearTimeout(timer);
          resolve(text);
        } else waiters.push(check);
      };
      check();
    });
  return { head, until, close: () => req.destroy() };
}

const boards = (text: string) => [...text.matchAll(/event: board\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("api/events greets with retry and the board, then sends the board an action changed", async () => {
  // Arrange
  const server = await start();
  const token = loadControlRoomState(stateFile).token;
  const events = connect(server.port, `/${token}/api/events`);
  // Act
  const res = await events.head;
  const first = await events.until((t) => boards(t).length >= 1);
  const origin = `http://127.0.0.1:${server.port}`;
  const posted = await new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: server.port,
        path: `/${token}/api/act/retry`,
        method: "POST",
        headers: { host: `127.0.0.1:${server.port}`, origin, "content-type": "application/json" },
      },
      (r) => {
        r.resume();
        r.on("end", () => resolve(r.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ repo: "r", initiative: "i", storyId: "V1" }));
  });
  const later = await events.until((t) => boards(t).some((b) => b.generation === 1));
  events.close();
  // Assert
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /text\/event-stream/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.match(String(res.headers["content-security-policy"]), /default-src 'self'/);
  assert.match(first, /^retry: 3000\n/);
  assert.equal(boards(first)[0].generation, 0);
  assert.equal(posted, 200);
  // An unchanged board is not sent again: one event per distinct board.
  assert.equal(boards(later).length, 2);
});

test("the board builder stops running once the last client has gone", async () => {
  // Arrange
  const server = await start();
  const token = loadControlRoomState(stateFile).token;
  const events = connect(server.port, `/${token}/api/events`);
  await events.until((t) => boards(t).length >= 1);
  await sleep(POLL_MS * 3);
  assert.ok(builds > 1, "the poll loop ran while a client was connected");
  // Act
  events.close();
  await sleep(POLL_MS * 2); // let the server see the disconnect
  const after = builds;
  await sleep(POLL_MS * 3);
  // Assert
  assert.equal(builds, after);
});

test("an idle stream gets a ping comment", async () => {
  // Arrange
  const server = await start({ pingMs: 50 });
  const token = loadControlRoomState(stateFile).token;
  const events = connect(server.port, `/${token}/api/events`);
  // Act
  await events.head;
  const text = await events.until((t) => t.includes(": ping\n\n"));
  events.close();
  // Assert
  assert.match(text, /: ping\n\n/);
});
