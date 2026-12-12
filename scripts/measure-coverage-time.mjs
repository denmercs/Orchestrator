// Times the per-test coverage recording with `detailed: false` (before) against `detailed: true` plus block folding (after).
// The Vitest/Jest fixture apps need their runners installed; this measures the same work in-process, so it runs offline:
// a generated 1500-function module is run and `takePreciseCoverage` is read once per simulated test, 5 runs, median.
// This is an in-process proxy for the recording cost, not a run of this repo's own suite (node:test has no orchestrator adapter).
// Usage: node scripts/measure-coverage-time.mjs [tests=200]
import { mkdtempSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { blocksFromCoverage } from "../test-orchestrator/coverage-map.mjs";

const tests = Number(process.argv[2] ?? 200);
const runs = 5;
const dir = mkdtempSync(join(tmpdir(), "coverage-time-"));
const source = Array.from({ length: 1500 }, (_, i) =>
  `export function f${i}(x) {\n  if (x > ${i}) {\n    return x + ${i};\n  }\n  if (x < 0) {\n    return -x;\n  }\n  return x;\n}\n`).join("");
writeFileSync(join(dir, "big.mjs"), source);
const mod = await import(pathToFileURL(join(dir, "big.mjs")).href);

const session = new Session();
session.connect();
const call = (method, params) => new Promise((resolve, reject) => session.post(method, params, (e, r) => (e ? reject(e) : resolve(r))));
await call("Profiler.enable");
let debugging = false;

async function time(detailed) {
  // Only the detailed path needs script sources, so only it enables the debugger (the old setups never did).
  if (detailed && !debugging) { await call("Debugger.enable"); debugging = true; }
  if (!detailed && debugging) { await call("Debugger.disable"); debugging = false; }
  await call("Profiler.startPreciseCoverage", { callCount: true, detailed });
  const sources = new Map();
  const getSource = async (scriptId) => {
    if (!sources.has(scriptId)) sources.set(scriptId, (await call("Debugger.getScriptSource", { scriptId })).scriptSource);
    return sources.get(scriptId);
  };
  const start = performance.now();
  for (let t = 0; t < tests; t++) {
    await call("Profiler.takePreciseCoverage");
    for (let i = 0; i < 400; i++) mod[`f${(t * 7 + i) % 1500}`](i - 200);
    const { result } = await call("Profiler.takePreciseCoverage");
    const functions = new Set();
    for (const s of result) for (const fn of s.functions) if (fn.functionName && fn.ranges[0].count > 0) functions.add(fn.functionName);
    if (detailed) await blocksFromCoverage(result, { root: dir, getSource });
  }
  const ms = performance.now() - start;
  await call("Profiler.stopPreciseCoverage");
  return ms;
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
await time(false); await time(true); // warm up
const before = [], after = [];
for (let r = 0; r < runs; r++) { before.push(await time(false)); after.push(await time(true)); }
const b = median(before), a = median(after);
console.log(`${tests} simulated tests, 1500-function module, median of ${runs}`);
console.log(`before (detailed:false): ${b.toFixed(0)} ms`);
console.log(`after  (detailed:true + block folding): ${a.toFixed(0)} ms`);
console.log(`slowdown: ${(((a - b) / b) * 100).toFixed(1)}% (${a - b <= b * 0.15 ? "within" : "over"} 15%)`);
session.disconnect();
