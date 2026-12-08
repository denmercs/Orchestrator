// Fails when the orchestrator setup file did not run in this project.
test("b project jest clock is pinned", () => {
  expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
});
