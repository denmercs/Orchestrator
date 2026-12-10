// Vitest setup file added by the orchestrator's wrapper config: records, per test, the named repo functions it ran.
import { appendFileSync } from "node:fs";
import { Session } from "node:inspector";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { blocksFromCoverage } from "./coverage-map.mjs";
import { afterEach, beforeEach } from "vitest";

const dump = process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
const root = process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd();

if (dump) {
  const session = new Session();
  session.connect();
  const call = (method, params) =>
    new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
  await call("Profiler.enable");
  await call("Debugger.enable");
  await call("Profiler.startPreciseCoverage", { callCount: true, detailed: true });

  // "file:///repo/cart.js" -> "cart.js"; undefined outside the repo or inside node_modules.
  const repoFile = (url) => {
    if (!url.startsWith("file:")) return undefined;
    const path = relative(root, fileURLToPath(url)).replaceAll("\\", "/");
    return path.startsWith("..") || path.includes("node_modules/") || /^[a-zA-Z]:/.test(path) ? undefined : path;
  };
  // Each script's source is fetched once; the block folding needs it to turn offsets into lines.
  const sources = new Map();
  const getSource = async (scriptId) => {
    if (!sources.has(scriptId)) sources.set(scriptId, (await call("Debugger.getScriptSource", { scriptId })).scriptSource);
    return sources.get(scriptId);
  };
  const fullName = (task) => {
    const names = [task.name];
    for (let suite = task.suite; suite && suite.name; suite = suite.suite) names.unshift(suite.name);
    return names.join(" ");
  };

  // Reset the call counters so the next test's coverage is only its own.
  beforeEach(async () => {
    await call("Profiler.takePreciseCoverage");
  });

  afterEach(async ({ task }) => {
    const { result } = await call("Profiler.takePreciseCoverage");
    const functions = new Set();
    for (const script of result) {
      const file = repoFile(script.url);
      if (!file) continue;
      for (const fn of script.functions) {
        if (fn.functionName && fn.ranges[0].count > 0) functions.add(`${file}#${fn.functionName}`);
      }
    }
    const file = relative(root, task.file.filepath).replaceAll("\\", "/");
    const entry = { id: `${file} > ${fullName(task)}`, file, line: task.location?.line ?? 0, functions: [...functions].sort(), blocks: await blocksFromCoverage(result, { root, getSource }) };
    appendFileSync(dump, `${JSON.stringify(entry)}\n`);
  });
}
