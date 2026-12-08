import { expect, test, vi } from "vitest";

// The spec turns fake timers on itself and sets its own time; the orchestrator's pinned clock must not override it.
vi.useFakeTimers();
vi.setSystemTime(new Date("2030-06-15T12:00:00Z"));

test("the spec's own fake clock wins over the pinned instant", () => {
  expect(new Date().getUTCFullYear()).toBe(2030);
});

test("advancing the fake timers fires timers and moves the clock", () => {
  const before = Date.now();
  let fired = false;
  setTimeout(() => {
    fired = true;
  }, 1000);
  vi.advanceTimersByTime(1000);
  expect(fired).toBe(true);
  expect(Date.now() - before).toBe(1000);
});
