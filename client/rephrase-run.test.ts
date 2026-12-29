import assert from "node:assert/strict";
import { test } from "node:test";
import { createRephraseRun, type RephraseHost } from "./rephrase-run";
import { editText, IDLE_REPHRASE, type RephraseState } from "./rephrase-model";

/** A host holding one text box, with every write and failure recorded. */
function box(text = "pls look", call: RephraseHost["call"] = async () => ({ text: "REWRITTEN" })) {
  const host = {
    text,
    state: IDLE_REPHRASE as RephraseState,
    failures: [] as string[],
    alive: true,
    call,
    read: () => ({ text: host.text, state: host.state }),
    write: (nextText: string, nextState: RephraseState) => {
      host.text = nextText;
      host.state = nextState;
    },
    fail: (message: string) => void host.failures.push(message),
    isAlive: () => host.alive,
    edit: (next: string) => host.write(next, editText(host.state, next)),
  };
  return host;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("run sends the text and context, shows busy, applies the rewrite, then Undo restores the original", async () => {
  const sent: unknown[] = [];
  const held = deferred<{ text: string }>();
  const host = box("pls look", (input) => {
    sent.push(input);
    return held.promise;
  });
  const run = createRephraseRun(host);
  const pending = run.run("Replying to Ana");
  assert.equal(host.state.kind, "busy");
  held.resolve({ text: "REWRITTEN" });
  await pending;
  assert.deepEqual(sent, [{ text: "pls look", context: "Replying to Ana" }]);
  assert.equal(host.text, "REWRITTEN");
  assert.equal(host.state.kind, "rewritten");
  await run.run();
  assert.equal(host.text, "pls look");
  assert.deepEqual(host.state, IDLE_REPHRASE);
  assert.equal(sent.length, 1, "Undo makes no call");
});

test("run without context sends no context field", async () => {
  const sent: unknown[] = [];
  const host = box("pls look", async (input) => {
    sent.push(input);
    return { text: "x" };
  });
  await createRephraseRun(host).run();
  assert.deepEqual(sent, [{ text: "pls look" }]);
});

test("run does nothing for an empty box or while busy", async () => {
  let calls = 0;
  const host = box("   ", async () => {
    calls++;
    return { text: "x" };
  });
  const run = createRephraseRun(host);
  await run.run();
  assert.equal(calls, 0);
  host.text = "text";
  const held = deferred<{ text: string }>();
  host.call = () => {
    calls++;
    return held.promise;
  };
  const first = run.run();
  await run.run();
  assert.equal(calls, 1);
  held.resolve({ text: "x" });
  await first;
});

test("a failure resets to idle, keeps the text and toasts the error message, or the S3 default", async () => {
  const host = box("pls look", async () => Promise.reject(new Error("down")));
  await createRephraseRun(host).run();
  assert.deepEqual(host.state, IDLE_REPHRASE);
  assert.equal(host.text, "pls look");
  assert.deepEqual(host.failures, ["down"]);
  const plain = box("pls look", async () => Promise.reject("nope"));
  await createRephraseRun(plain).run();
  assert.deepEqual(plain.failures, ["Could not tighten."]);
});

test("cancel drops a late success: nothing is written", async () => {
  const held = deferred<{ text: string }>();
  const host = box("pls look", () => held.promise);
  const run = createRephraseRun(host);
  const pending = run.run();
  run.cancel();
  host.write("", IDLE_REPHRASE); // the draft was closed
  held.resolve({ text: "REWRITTEN" });
  await pending;
  assert.equal(host.text, "");
  assert.deepEqual(host.state, IDLE_REPHRASE);
});

test("cancel drops a late failure: no toast and no reset", async () => {
  const held = deferred<{ text: string }>();
  const host = box("pls look", () => held.promise);
  const run = createRephraseRun(host);
  const pending = run.run();
  run.cancel();
  host.write("other draft", IDLE_REPHRASE); // a different draft was opened
  held.reject(new Error("down"));
  await pending;
  assert.deepEqual(host.failures, []);
  assert.equal(host.text, "other draft");
});

test("cancel leaves the box alone even if the host did not reset it", async () => {
  const held = deferred<{ text: string }>();
  const host = box("pls look", () => held.promise);
  const run = createRephraseRun(host);
  const pending = run.run();
  run.cancel();
  held.resolve({ text: "REWRITTEN" });
  await pending;
  assert.equal(host.text, "pls look");
});

test("an older run's failure does not toast or reset a newer run", async () => {
  const first = deferred<{ text: string }>();
  const second = deferred<{ text: string }>();
  const replies = [first, second];
  const host = box("pls look", () => replies.shift()!.promise);
  const run = createRephraseRun(host);
  const a = run.run();
  run.cancel();
  host.write("pls look", IDLE_REPHRASE);
  const b = run.run();
  first.reject(new Error("old"));
  await a;
  assert.deepEqual(host.failures, []);
  assert.equal(host.state.kind, "busy");
  second.resolve({ text: "NEW" });
  await b;
  assert.equal(host.text, "NEW");
});

test("a rewrite for text the user changed meanwhile is dropped", async () => {
  const held = deferred<{ text: string }>();
  const host = box("pls look", () => held.promise);
  const pending = createRephraseRun(host).run();
  host.edit("pls look now");
  held.resolve({ text: "REWRITTEN" });
  await pending;
  assert.equal(host.text, "pls look now");
  assert.deepEqual(host.state, IDLE_REPHRASE);
});

test("nothing is written or toasted after the panel unmounted", async () => {
  const held = deferred<{ text: string }>();
  const host = box("pls look", () => held.promise);
  const pending = createRephraseRun(host).run();
  host.alive = false;
  held.reject(new Error("down"));
  await pending;
  assert.deepEqual(host.failures, []);
  assert.equal(host.state.kind, "busy");
});
