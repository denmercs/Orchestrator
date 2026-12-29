import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { LoopHost } from "../shared/loop-host";
import { createControlRoomConnection } from "./control-room-connection";

type Paseo = PluginHandlerContext["paseo"];

// A fake loop that records the hosts it is handed, and a fake paseo whose projects probe is scripted.
function setup(probe: () => Promise<unknown>) {
  const hosts: LoopHost[] = [];
  const loop = { rememberHost: (host: LoopHost) => void hosts.push(host) };
  let probes = 0;
  const paseo = {
    projects: {
      list: () => {
        probes += 1;
        return probe();
      },
    },
  } as unknown as Paseo;
  let clock = 1_000;
  const connection = createControlRoomConnection({ loop, now: () => clock, probeTimeoutMs: 20 });
  return { connection, hosts, paseo, probes: () => probes, advance: (ms: number) => {
    clock += ms;
  } };
}

test("not connected and no handle before any handler has remembered one", async () => {
  const { connection, probes } = setup(async () => ({ projects: [] }));
  assert.equal(connection.paseo(), null);
  assert.equal(await connection.connected(), false);
  assert.equal(probes(), 0);
});

test("rememberPaseo hands the loop a paseo host and exposes the handle", async () => {
  const { connection, hosts, paseo } = setup(async () => ({ projects: [{ projectId: "p1", projectRootPath: "/repo" }] }));
  connection.rememberPaseo(paseo);
  assert.equal(connection.paseo(), paseo);
  assert.equal(hosts.length, 1);
  // The host is the paseo one: it answers from the handle's projects.
  assert.deepEqual(await hosts[0].listProjects(), [{ projectId: "p1", projectRootPath: "/repo" }]);
});

test("connected once a projects probe resolves", async () => {
  const { connection, paseo } = setup(async () => ({ projects: [] }));
  connection.rememberPaseo(paseo);
  assert.equal(await connection.connected(), true);
});

test("not connected when the probe rejects", async () => {
  const { connection, paseo } = setup(async () => Promise.reject(new Error("daemon down")));
  connection.rememberPaseo(paseo);
  assert.equal(await connection.connected(), false);
});

test("not connected when the probe takes longer than the timeout", async () => {
  const { connection, paseo } = setup(() => new Promise(() => {}));
  connection.rememberPaseo(paseo);
  assert.equal(await connection.connected(), false);
});

test("probes at most once per 30 seconds, then again after", async () => {
  const { connection, paseo, probes, advance } = setup(async () => ({ projects: [] }));
  connection.rememberPaseo(paseo);
  await connection.connected();
  advance(29_000);
  assert.equal(await connection.connected(), true);
  assert.equal(probes(), 1);
  advance(1_001);
  await connection.connected();
  assert.equal(probes(), 2);
});

test("a failed probe is also reused for 30 seconds", async () => {
  const { connection, paseo, probes, advance } = setup(async () => Promise.reject(new Error("down")));
  connection.rememberPaseo(paseo);
  await connection.connected();
  advance(5_000);
  assert.equal(await connection.connected(), false);
  assert.equal(probes(), 1);
});
