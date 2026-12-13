import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { contextWatchFile, loadContextWatch, saveContextWatch, type ContextWatchSnapshot } from "./context-watch-store";

let dir = "";
let file = "";
const warnings: string[] = [];
const realWarn = console.warn;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "context-watch-store-"));
  file = join(dir, "nested", "context-watch.json");
  warnings.length = 0;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
});
afterEach(() => {
  console.warn = realWarn;
  rmSync(dir, { recursive: true, force: true });
});

const FULL: ContextWatchSnapshot = {
  version: 1,
  sessions: {
    a1: {
      provider: "claude",
      reading: { used: 120_000, max: 200_000, level: "amber", capability: "full", strategy: "native" },
      memory: { warned: ["amber"], mode: "remind", auto: "sent" },
      labels: { "loop-step": "implement", "loop-story": "S9" },
      replay: true,
      lastTurnId: "t-7",
    },
  },
  pendingFresh: { n1: { used: 150_000, trigger: "auto", fallback: "fresh" }, n2: { used: null } },
  autoPending: ["a1"],
};

test("contextWatchFile: lives under .orchestrator in the home folder", () => {
  assert.equal(contextWatchFile("/home/x"), join("/home/x", ".orchestrator", "context-watch.json"));
});

test("a save then a load gives back every field, through a temp file that is gone afterwards", () => {
  // Act
  saveContextWatch(file, FULL);
  const loaded = loadContextWatch(file);

  // Assert: round trip, and only the final file is left in the folder
  assert.deepEqual(loaded, FULL);
  assert.deepEqual(readdirSync(join(dir, "nested")), ["context-watch.json"]);
  assert.deepEqual(warnings, []);
});

test("a missing file loads as empty without a warning", () => {
  assert.deepEqual(loadContextWatch(file), { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] });
  assert.deepEqual(warnings, []);
});

test("a corrupt file loads as empty and logs a warning", () => {
  // Arrange
  mkdirSync(join(dir, "nested"));
  writeFileSync(file, "{ not json", "utf8");

  // Act + Assert
  assert.deepEqual(loadContextWatch(file), { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /context watch/);
});

test("a file in another version loads as empty and logs a warning", () => {
  // Arrange
  mkdirSync(join(dir, "nested"));
  writeFileSync(file, JSON.stringify({ ...FULL, version: 2 }), "utf8");

  // Act + Assert
  assert.deepEqual(loadContextWatch(file), { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] });
  assert.equal(warnings.length, 1);
});

test("a file that cannot be read (a folder in its place) loads as empty and logs a warning", () => {
  // Arrange: the path is a directory, so reading fails with something other than "missing"
  mkdirSync(file, { recursive: true });

  // Act + Assert
  assert.deepEqual(loadContextWatch(file), { version: 1, sessions: {}, pendingFresh: {}, autoPending: [] });
  assert.equal(warnings.length, 1);
});

test("a malformed session entry is dropped while a good one stays", () => {
  // Arrange: one session with an empty reading and numbers in warned, one intact
  mkdirSync(join(dir, "nested"));
  const good = FULL.sessions.a1;
  const bad = { provider: "claude", reading: {}, memory: { warned: [1], mode: "normal", auto: "armed" }, lastTurnId: null };
  writeFileSync(file, JSON.stringify({ ...FULL, sessions: { good, bad } }), "utf8");

  // Act
  const loaded = loadContextWatch(file);

  // Assert
  assert.deepEqual(Object.keys(loaded.sessions), ["good"]);
});

test("a session saved without a lastTurnId loads with null", () => {
  // Arrange
  mkdirSync(join(dir, "nested"));
  const { lastTurnId: _omitted, ...rest } = FULL.sessions.a1!;
  writeFileSync(file, JSON.stringify({ ...FULL, sessions: { a1: rest } }), "utf8");

  // Act + Assert
  assert.equal(loadContextWatch(file).sessions.a1?.lastTurnId, null);
});
