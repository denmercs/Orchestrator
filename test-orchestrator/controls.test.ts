import assert from "node:assert/strict";
import { test } from "node:test";
import { controlsLine, defaultControls, resolveControls } from "./controls.ts";
import { OrchestratorConfigError } from "./types.ts";

test("resolveControls with nothing gives the defaults", () => {
  // Assert: the pinned defaults every run starts from.
  assert.deepEqual(resolveControls(), {
    seed: 1,
    clock: "2026-01-01T00:00:00.000Z",
    timeZone: "UTC",
    locale: "en-US",
    browser: "chromium",
    viewport: { width: 1280, height: 720 },
    allowHosts: ["localhost", "127.0.0.1", "[::1]"],
    runtimeErrors: "warn",
  });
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

test("the e2e controls default to chromium at 1280x720 on local hosts only, and a partial override keeps the rest", () => {
  // Assert: the defaults, and an override of one e2e control leaves the others alone.
  const c = resolveControls();
  assert.equal(c.browser, "chromium");
  assert.deepEqual(c.viewport, { width: 1280, height: 720 });
  assert.deepEqual(c.allowHosts, ["localhost", "127.0.0.1", "[::1]"]);
  assert.deepEqual(resolveControls({ allowHosts: ["example.test"] }), { ...defaultControls, allowHosts: ["example.test"] });
});

test("a bad viewport or an empty allowHosts throws OrchestratorConfigError", () => {
  // Arrange: sizes that are zero, negative, fractional or not numbers, and host lists that are empty or hold a blank entry.
  const bad = [
    { viewport: { width: 0, height: 720 } },
    { viewport: { width: 1280, height: -1 } },
    { viewport: { width: 1280.5, height: 720 } },
    { viewport: { width: Number.NaN, height: 720 } },
    { allowHosts: [] },
    { allowHosts: [""] },
  ];
  // Act + Assert
  for (const controls of bad) {
    assert.throws(() => resolveControls(controls), OrchestratorConfigError, JSON.stringify(controls));
  }
});

test("controlsLine appends the e2e part only when asked", () => {
  // Arrange
  const c = resolveControls();
  const unit = "Pinned: seed 1 · clock 2026-01-01T00:00:00.000Z · TZ UTC · locale en-US";
  // Assert: e2e adds browser, viewport and hosts; without the flag the line is unchanged.
  assert.equal(controlsLine(c), unit);
  assert.equal(controlsLine(c, false), unit);
  assert.equal(controlsLine(c, true), `${unit} · browser chromium · viewport 1280x720 · hosts localhost,127.0.0.1,[::1]`);
});

test("runtimeErrors defaults to warn, accepts fail, rejects anything else", () => {
  // Arrange: values that are not exactly "warn" or "fail".
  const bad = ["error", "FAIL", "", true, 1, null];
  // Assert: the default, the accepted override, and a config error for the rest.
  assert.equal(resolveControls().runtimeErrors, "warn");
  assert.equal(resolveControls({ runtimeErrors: "fail" }).runtimeErrors, "fail");
  assert.equal(resolveControls({ runtimeErrors: "warn" }).runtimeErrors, "warn");
  for (const runtimeErrors of bad) {
    assert.throws(() => resolveControls({ runtimeErrors } as never), OrchestratorConfigError, JSON.stringify(runtimeErrors));
  }
});
