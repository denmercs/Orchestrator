// The config fakes timers globally, so Date is already fake before the orchestrator's setup file runs; the pin must leave it alone.
jest.setSystemTime(new Date("2030-06-15T12:00:00Z"));

test("the config's fake clock wins over the pinned instant", () => {
  expect(new Date().getUTCFullYear()).toBe(2030);
});

test("advancing the fake timers moves the clock", () => {
  const before = Date.now();
  jest.advanceTimersByTime(1000);
  expect(Date.now() - before).toBe(1000);
});
