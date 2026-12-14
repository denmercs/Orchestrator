// node:test reporter: one JSON line per test file with the summed duration of its top-level tests and a test count.
// Run: node --import ./test-support/register.mjs --test --test-reporter=./docs/measurements/ci-time/file-times-reporter.mjs
export default async function* fileTimes(source) {
  const files = new Map();
  for await (const { type, data } of source) {
    if ((type !== "test:pass" && type !== "test:fail") || !data?.file) continue;
    const row = files.get(data.file) ?? { file: data.file, durationMs: 0, tests: 0 };
    if (data.nesting === 0) row.durationMs += data.details.duration_ms;
    if (data.details.type !== "suite") row.tests += 1;
    files.set(data.file, row);
  }
  for (const row of files.values()) yield `${JSON.stringify(row)}\n`;
}
