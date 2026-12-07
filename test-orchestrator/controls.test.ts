import assert from "node:assert/strict";
import { test } from "node:test";
import { controlsLine, defaultControls, resolveControls } from "./controls.ts";
import { OrchestratorConfigError } from "./types.ts";

test("resolveControls with nothing gives the defaults", () => {
  // Assert: the pinned defaults every run starts from.
  assert.deepEqual(resolveControls(), { seed: 1, clock: "2026-01-01T00:00:00.000Z", timeZone: "UTC", locale: "en-US" });
  assert.deepEqual(resolveControls({}), defaultControls);
});

test("a partial override changes only the given control", () => {
  // Assert: each override lands and every other control keeps its default.
  assert.deepEqual(resolveControls({ seed: 42 }), { ...defaultControls, seed: 42 });
  assert.deepEqual(resolveControls({ timeZone: "Asia/Tokyo", locale: "de-DE" }), { ...defaultControls, timeZone: "Asia/Tokyo", locale: "de-DE" });
  // Edge: both ends of the seed range are valid.
  assert.equal(resolveControls({ seed: 0 }).seed, 0);
  assert.equal(resolveControls({ seed: 2 ** 32 - 1 }).seed, 2 ** 32 - 1);
});

test("a bad seed, clock, zone or locale throws OrchestratorConfigError", () => {
  // Arrange: values a run must refuse (out of range, fractional, not a number, not ISO, unknown zone, malformed locale).
  const bad = [
    { seed: -1 },
    { seed: 2 ** 32 },
    { seed: 1.5 },
    { seed: Number.NaN },
    { clock: "yesterday" },
    { clock: "2026-01-01" },
    { clock: "2026-02-31T00:00:00.000Z" },
    { timeZone: "Mars/Olympus" },
    { locale: "not a locale!" },
  ];
  // Act + Assert: each one throws the config error.
  for (const controls of bad) {
    assert.throws(() => resolveControls(controls), OrchestratorConfigError, JSON.stringify(controls));
  }
});

test("controlsLine lists every pinned value on one line", () => {
  // Assert: seed, clock, zone and locale appear, so a human can copy the seed to replay.
  assert.equal(controlsLine(defaultControls), "Pinned: seed 1 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US");
  assert.equal(controlsLine(resolveControls({ seed: 42 })), "Pinned: seed 42 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US");
});
