import { expect, test } from "vitest";

// Each test asserts what the orchestrator's default controls produce (seed 1, 2026-01-01T00:00:00Z, UTC, en-US).
test("clock is frozen at the pinned instant", () => {
  expect(Date.now()).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
  expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
  expect(new Date().getHours()).toBe(0);
});

test("random values follow the seed", () => {
  expect([Math.random(), Math.random(), Math.random()]).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
});

test("time zone and locale are pinned", () => {
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  expect({ locale, timeZone }).toEqual({ locale: "en-US", timeZone: "UTC" });
});

test("numbers format in the pinned locale", () => {
  expect((1234.5).toLocaleString()).toBe("1,234.5");
});
