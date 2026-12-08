// Jest setup file added by the orchestrator's wrapper config when coverage is asked for: records, per test, the named
// repo functions it ran. Plain CommonJS, because Jest loads setup files through its own module system.
const { appendFileSync } = require("node:fs");
const { Session } = require("node:inspector");
const { relative } = require("node:path");
const { fileURLToPath } = require("node:url");

// Closes the inspector session below, for a caller that loads this file outside Jest.
module.exports = { disconnect() {} };

const dump = process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
const root = process.env.TEST_ORCHESTRATOR_ROOT || process.cwd();

if (dump) {
  const session = new Session();
  session.connect();
  module.exports.disconnect = () => session.disconnect();
  const call = (method, params) =>
    new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));

  // A script URL is an absolute path or a file:/// URL; the repo-relative path, or undefined outside the repo or inside node_modules.
  const repoFile = (url) => {
    if (!url || url.startsWith("node:")) return undefined;
    const absolute = url.startsWith("file:") ? fileURLToPath(url) : url;
    const path = relative(root, absolute).replaceAll("\\", "/");
    return path.startsWith("..") || path.includes("node_modules/") || /^[a-zA-Z]:/.test(path) ? undefined : path;
  };

  // Starting is a no-op when already on; taking resets the call counters, so the next test's coverage is only its own.
  beforeEach(async () => {
    await call("Profiler.enable");
    await call("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
    await call("Profiler.takePreciseCoverage");
  });

  afterEach(async () => {
    const { result } = await call("Profiler.takePreciseCoverage");
    const functions = new Set();
    for (const script of result) {
      const file = repoFile(script.url);
      if (!file) continue;
      for (const fn of script.functions) {
        // Jest wraps every module in a function named Object.<anonymous>; it runs for every file and says nothing about the change.
        if (fn.functionName && fn.functionName !== "Object.<anonymous>" && fn.ranges[0].count > 0) functions.add(`${file}#${fn.functionName}`);
      }
    }
    const { currentTestName, testPath } = expect.getState();
    const specFile = relative(root, testPath).replaceAll("\\", "/");
    // The line is not visible here; the adapter fills it from the report.
    const entry = { id: `${specFile} > ${currentTestName}`, file: specFile, line: 0, functions: [...functions].sort() };
    appendFileSync(dump, `${JSON.stringify(entry)}\n`);
  });
}
