import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarnessAutosync, harnessAutosync, MAX_BUSY_RETRIES, type SyncRun } from "./harness-autosync";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function recorder(result: { busy: boolean } | Error = { busy: false }) {
  const calls: string[] = [];
  const run: SyncRun = async (repo) => {
    calls.push(repo);
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, run };
}

test("several merges in a row produce one sync per repo", async () => {
  const { calls, run } = recorder();
  const autosync = createHarnessAutosync({ delayMs: 40, run, enabled: () => true });
  autosync.request("/repo/a", "/repo/a/.harness/initiatives/x");
  autosync.request("/repo/a", "/repo/a/.harness/initiatives/x");
  await tick(10);
  autosync.request("/repo/a", "/repo/a/.harness/initiatives/y");
  autosync.request("/repo/b");
  assert.deepEqual(calls, [], "nothing runs before the quiet period ends");
  await tick(120);
  assert.deepEqual(calls.sort(), ["/repo/a", "/repo/b"]);
});

test("a request while a sync runs starts one more sync after it, not two at once", async () => {
  let active = 0, most = 0, count = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const run: SyncRun = async () => {
    count++;
    active++;
    most = Math.max(most, active);
    if (count === 1) await gate;
    active--;
    return { busy: false };
  };
  const autosync = createHarnessAutosync({ delayMs: 5, run, enabled: () => true });
  autosync.request("/repo");
  await tick(30);
  autosync.request("/repo");
  autosync.request("/repo");
  await tick(30);
  release();
  await autosync.flush();
  assert.equal(count, 2);
  assert.equal(most, 1);
});

test("a failed sync is reported with the initiatives it covered, and never throws", async () => {
  const { run } = recorder(new Error("push failed"));
  const failures: [string, string, string[]][] = [];
  const autosync = createHarnessAutosync({ delayMs: 1, run, enabled: () => true, onFailure: (...args) => void failures.push(args) });
  assert.equal(autosync.request("/repo", "/repo/.harness/initiatives/x"), true);
  await autosync.flush();
  assert.deepEqual(failures, [["/repo", "push failed", ["/repo/.harness/initiatives/x"]]]);
});

test("a sync that finds the lock held tries again later, a bounded number of times", async () => {
  const { calls, run } = recorder({ busy: true });
  const autosync = createHarnessAutosync({ delayMs: 1, busyRetryMs: 1, run, enabled: () => true });
  autosync.request("/repo");
  await autosync.flush();
  assert.equal(calls.length, 1 + MAX_BUSY_RETRIES);
});

test("a repo that has never synced is left alone, and a throwing check never escapes", async () => {
  const { calls, run } = recorder();
  const autosync = createHarnessAutosync({ delayMs: 1, run, enabled: (repo) => repo === "/synced" });
  assert.equal(autosync.request("/never"), false);
  const throwing = createHarnessAutosync({ delayMs: 1, run, enabled: () => { throw new Error("boom"); } });
  assert.equal(throwing.request("/repo"), false);
  await autosync.flush();
  assert.deepEqual(calls, []);
});

test("the shared instance does nothing under the test runner", () => {
  assert.equal(harnessAutosync.request(process.cwd()), false);
});
