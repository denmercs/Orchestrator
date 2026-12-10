import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_LOOP_CONFIG } from "../shared/initiative-loop";
import { loadControlRoomState, saveAutoConfirm, saveParallel, savePort, withParallelOverride } from "./control-room-state";

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "control-room-state-"));
  return { file: join(dir, "nested", "control-room.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("first load creates a 48-hex token, port 47615 and the defaults; the second load returns the same", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    assert.match(first.token, /^[0-9a-f]{48}$/);
    assert.equal(first.port, 47615);
    assert.deepEqual(first.autoConfirm, { cap: false, round: false, parallel: false });
    assert.equal(first.parallel, null);
    assert.deepEqual(loadControlRoomState(file), first);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    done();
  }
});

test("savePort keeps the token and stores the new port", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    savePort(file, 51000);
    assert.deepEqual(loadControlRoomState(file), { ...first, port: 51000 });
  } finally {
    done();
  }
});

test("saveAutoConfirm flips one kind, keeps token, port and the other flags, and stays allow-listed", () => {
  const { file, done } = tempFile();
  try {
    // Arrange: a state with a moved port and a stray key an earlier version might have left behind
    const first = loadControlRoomState(file);
    savePort(file, 50500);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), secret: "x" }), "utf8");
    // Act
    saveAutoConfirm(file, "cap", true);
    saveAutoConfirm(file, "round", true);
    saveAutoConfirm(file, "cap", false);
    // Assert: only round is on, token and port survive, and no unknown key was written
    const loaded = loadControlRoomState(file);
    assert.equal(loaded.autoConfirm.cap, false);
    assert.equal(loaded.autoConfirm.round, true);
    assert.equal(loaded.token, first.token);
    assert.equal(loaded.port, 50500);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort(), ["autoConfirm", "parallel", "port", "token", "version"]);
  } finally {
    done();
  }
});

test("a corrupt or wrong-version file is replaced with a fresh state", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    writeFileSync(file, "{not json", "utf8");
    const second = loadControlRoomState(file);
    assert.match(second.token, /^[0-9a-f]{48}$/);
    assert.notEqual(second.token, first.token);
    writeFileSync(file, JSON.stringify({ ...second, version: 99, port: 1234 }), "utf8");
    const third = loadControlRoomState(file);
    assert.notEqual(third.token, second.token);
    assert.equal(third.port, 47615);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);
  } finally {
    done();
  }
});

test("nothing but the documented keys is written, even when the file held others", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    writeFileSync(file, JSON.stringify({ ...first, secret: "x", autoConfirm: { ...first.autoConfirm, extra: true } }), "utf8");
    savePort(file, 50000);
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(written).sort(), ["autoConfirm", "parallel", "port", "token", "version"]);
    assert.deepEqual(Object.keys(written.autoConfirm).sort(), ["cap", "parallel", "round"]);
    assert.equal(written.token, first.token);
  } finally {
    done();
  }
});

test("saveParallel writes the override, keeps the other keys, and null clears it", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    saveParallel(file, 3);
    assert.deepEqual(loadControlRoomState(file), { ...first, parallel: 3 });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).parallel, 3);
    saveParallel(file, null);
    assert.deepEqual(loadControlRoomState(file), first);
  } finally {
    done();
  }
});

test("saveParallel refuses a value outside 1 to 4 and leaves the file alone", () => {
  const { file, done } = tempFile();
  try {
    const first = loadControlRoomState(file);
    for (const bad of [0, 5, 2.5, -1, Number.NaN]) assert.throws(() => saveParallel(file, bad), /parallel/i);
    assert.deepEqual(loadControlRoomState(file), first);
  } finally {
    done();
  }
});

test("withParallelOverride lets the state's parallel win and falls back to the setting when cleared", () => {
  const config = { ...DEFAULT_LOOP_CONFIG, parallel: 2 };
  assert.equal(withParallelOverride(config, 4).parallel, 4);
  assert.equal(withParallelOverride(config, null).parallel, 2);
  assert.equal(withParallelOverride(config, 4).holdFrom, config.holdFrom);
});
