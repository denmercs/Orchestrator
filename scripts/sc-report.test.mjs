import assert from "node:assert/strict";
import { test } from "node:test";
import { scLines } from "../shared/learning-report.ts";
import { run } from "./sc-report.mjs";

const sc = {
  n: { memory: 1, holdout: 2 },
  sc1: { verdict: "not enough data yet", memory: null, holdout: null },
  sc2: { verdict: "not enough data yet", memory: null, holdout: null },
  sc3: { verdict: "not enough data yet", memory: null, holdout: null },
  sc4: { verdict: "not enough data yet", memory: null, holdout: null, outside: { memory: 0, holdout: 0 } },
};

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
