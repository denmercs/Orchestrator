import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resultFile, takeStartFile } from "./start-file";
import { factoryTickRequest, tickFactoryTickFile } from "./factory-tick-trigger";
import type { TickPaseo } from "./factory-tick";

test("factory tick file request is consumed once", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-tick-"));
  const file = join(dir, "factory-tick.json");
  writeFileSync(file, JSON.stringify({ action: "tick", repo: dir }));
  assert.deepEqual(takeStartFile(file, factoryTickRequest)?.ok, true);
  assert.equal(takeStartFile(file, factoryTickRequest), null);
});

test("tickFactoryTickFile writes a result when Paseo is ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-tick-"));
  const file = join(dir, "factory-tick.json");
  writeFileSync(file, JSON.stringify({ action: "tick", repo: dir }));
  const ports: TickPaseo = {
    agents: {
      ref: () => ({ refresh: async () => null }),
      create: async () => ({ id: "x" }),
    },
    profiles: async () => ({ list: [], runnerProfileId: "" }),
  };
  await tickFactoryTickFile(file, () => true, async () => dir, ports);
  const out = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(resultFile(file), "utf8")));
  assert.equal(out.ok, true);
  assert.equal(out.repo, dir);
});