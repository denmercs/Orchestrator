import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { shopRoot } from "./fixtures/replay.ts";

let child: ChildProcess;
let dir: string;
let appPort: number;
let controlPort: number;

type Hits = { functions: string[]; lines: string[] };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
const control = async (path: string) => (await fetch(`http://127.0.0.1:${controlPort}${path}`, { method: "POST" })).json() as Promise<Hits>;

before(async () => {
  // Arrange: the shop server started with the coverage preload, its control port announced in a temp dir.
  dir = mkdtempSync(join(tmpdir(), "server-coverage-"));
  appPort = await freePort();
  child = spawn(process.execPath, ["--import", "./test-orchestrator/server-coverage.mjs", "test-orchestrator/fixtures/shop-app/server.mjs"], {
    env: { ...process.env, PORT: String(appPort), TEST_ORCHESTRATOR_SERVER_COVERAGE: dir, TEST_ORCHESTRATOR_ROOT: shopRoot },
    stdio: "ignore",
  });
  const portFile = join(dir, `${child.pid}.port`);
  controlPort = Number(await until(() => existsSync(portFile) && readFileSync(portFile, "utf8").trim(), "the control port file"));
  await until(() => fetch(`http://127.0.0.1:${appPort}/`).then((r) => r.ok, () => false), "the server to listen");
});

after(() => {
  child?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("take returns the repo functions the server ran since reset, and nothing once taken", async () => {
  // Arrange: counters cleared, so the startup and the readiness probe do not count.
  await control("/reset");

  // Act: one request that reaches the stock module.
  const stock = await fetch(`http://127.0.0.1:${appPort}/api/stock`);
  const first = await control("/take");
  const second = await control("/take");

  // Assert: the request worked, its function is reported once, and a take with no request in between holds none.
  assert.equal(stock.status, 200);
  assert.ok(first.functions.includes("stock.js#inStock"), `hits: ${JSON.stringify(first.functions)}`);
  assert.deepEqual(second.functions, []);
});

test("reset discards hits from requests made before it", async () => {
  // Arrange: a request that reaches the stock module, so there is something to discard.
  await fetch(`http://127.0.0.1:${appPort}/api/stock`);

  // Act: reset, then take with no request in between.
  await control("/reset");
  const taken = await control("/take");

  // Assert
  assert.deepEqual(taken.functions, []);
});
