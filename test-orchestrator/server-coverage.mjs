// Preload (`node --import`) for the app server under test: records which repo functions the server ran, per request window.
// It exposes a control endpoint on 127.0.0.1 (random port, written to `<TEST_ORCHESTRATOR_SERVER_COVERAGE>/<pid>.port`):
// POST /reset starts a fresh window; POST /take returns `{functions, lines, blocks}` hit since the last reset or take.
// Repo files are those under TEST_ORCHESTRATOR_ROOT (default: the working directory); anything else is dropped.
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Session } from "node:inspector";
import { findSourceMap } from "node:module";
import { join } from "node:path";
import { hitsOf } from "./coverage-map.mjs";

const dir = process.env.TEST_ORCHESTRATOR_SERVER_COVERAGE;

if (dir) {
  const root = process.env.TEST_ORCHESTRATOR_ROOT ?? process.cwd();
  process.setSourceMapsEnabled(true);
  const session = new Session();
  session.connect();
  const call = (method, params) =>
    new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result))));
  await call("Profiler.enable");
  await call("Debugger.enable");
  const start = () => call("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  await start();

  // Generated source is only needed for scripts that have a source map, and never changes, so fetch it once.
  const sources = new Map();
  const sourceOf = async (script) => {
    if (!sources.has(script.scriptId)) sources.set(script.scriptId, (await call("Debugger.getScriptSource", { scriptId: script.scriptId })).scriptSource);
    return sources.get(script.scriptId);
  };
  // Counts restart on every take, so a take is both "read" and "reset".
  const take = async () => {
    const { result } = await call("Profiler.takePreciseCoverage");
    const scripts = [];
    for (const script of result) {
      if (!script.url.startsWith("file:")) continue;
      const mapped = findSourceMap(script.url);
      scripts.push(mapped ? { ...script, source: await sourceOf(script), map: mapped.payload } : script);
    }
    return hitsOf(scripts, { root, sourceMapOf: (script) => script.map });
  };

  const control = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || !["/reset", "/take"].includes(request.url ?? "")) {
        response.writeHead(404).end();
        return;
      }
      // A reset only discards the counts; a take also maps them to repo functions.
      let hits;
      if (request.url === "/take") hits = await take();
      else {
        await call("Profiler.takePreciseCoverage");
        hits = { functions: [], lines: [], blocks: [] };
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(hits));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  control.unref();
  control.listen(0, "127.0.0.1", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${process.pid}.port`), String(control.address().port));
  });
}
