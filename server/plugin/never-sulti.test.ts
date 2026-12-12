import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { neverSulti } from "./never-sulti";
import type { PaseoHandle } from "../rpc/deps";

test("neverSulti refuses to hand out the Sulti session and passes every other agent through", () => {
  const home = mkdtempSync(join(tmpdir(), "never-sulti-"));
  try {
    writeFileSync(join(home, "sulti.json"), JSON.stringify({ agent: "sulti-1" }));
    const handle = { agents: { ref: (id: string) => ({ id }) } } as unknown as PaseoHandle;
    const guarded = neverSulti(handle, home);
    assert.throws(() => guarded.agents.ref("sulti-1"), /never steers the Sulti session/);
    assert.deepEqual(guarded.agents.ref("worker-1"), { id: "worker-1" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
