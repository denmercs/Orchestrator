import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scLines } from "../shared/learning-report.ts";
import { run } from "./sc-report.mjs";

const sc = [{
  provider: "claude",
  n: { memory: 1, holdout: 2 },
  sc1: { verdict: "not enough data yet", memory: null, holdout: null },
  sc2: { verdict: "not enough data yet", memory: null, holdout: null },
  sc3: { verdict: "not enough data yet", memory: null, holdout: null },
  sc4: { verdict: "not enough data yet", memory: null, holdout: null, outside: { memory: 0, holdout: 0 } },
}];

test("run prints the five SC lines for the given repo", async () => {
  const lines = [];
  const reads = [];
  const read = async (repo) => {
    reads.push(repo);
    return { sc };
  };
  const code = await run(["--repo", "/some/repo"], { read, log: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.deepEqual(reads, ["/some/repo"]);
  assert.deepEqual(lines, scLines(sc));
  assert.equal(lines.length, 5);
  assert.match(lines[0], /SC-1 cost per story/);
});

test("run without --repo prints usage and exits 2", async () => {
  const lines = [];
  const code = await run([], { read: async () => assert.fail("must not read"), log: (l) => lines.push(l) });
  assert.equal(code, 2);
  assert.match(lines.join("\n"), /usage: sc-report\.mjs --repo <path>/);
});

test("run without an injected read counts the repo's own merged factory slice per arm", async () => {
  // Real wiring: readLearningReport + repoSource + utcToday against a temp repo with one merged memory slice.
  const repo = mkdtempSync(join(tmpdir(), "sc-report-"));
  try {
    const dir = join(repo, ".harness", "factory", "missions", "birds", "slices", "mem-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.md"), "---\nkind: ship\nphase: ship\nrun: off\nmerged: 2026-12-01T12:00:00.000Z\n---\n");
    writeFileSync(join(dir, "story-merged.md"), "---\nid: mem-1\nstatus: merged\nmerged_at: 2026-12-01T12:00:00.000Z\nmemory_arm: memory\n---\n\n## Outcome\n");
    const lines = [];
    const code = await run(["--repo", repo], { log: (l) => lines.push(l) });
    assert.equal(code, 0);
    assert.equal(lines.length, 5);
    assert.match(lines[0], /SC-1 cost per story/);
    assert.match(lines.join("\n"), /memory 1/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
