import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { maestroAdapter } from "./maestro.ts";

// Live check of the Maestro spawn half on an Android TV device. Run with `npm run test:live`; never part of `npm test` or CI.
const appRoot = join(import.meta.dirname, "fixtures", "maestro-tv-app");

const hasMaestro = (() => {
  try {
    execFileSync("maestro", ["--version"], { stdio: "ignore", shell: process.platform === "win32" });
    return true;
  } catch {
    return false;
  }
})();

// The adapter's own device probe for android-tv (a booted device whose ro.build.characteristics contains `tv`).
const booted = hasMaestro
  ? !(await maestroAdapter({ spawn: async () => "<testsuites/>" }).run({ root: appRoot, tests: [], env: {}, controls: defaultControls, platforms: ["android-tv"] })).notTested?.length
  : false;
const skip = booted ? false : hasMaestro ? "no booted Android TV device; boot an Android TV emulator and run again" : "`maestro` is not installed or not on PATH; install it from https://maestro.dev";
if (skip) console.log(`maestro-tv.live.ts skipped: ${skip}`);

test("the real Maestro runs browse.yaml on the first booted Android TV device and reports one result for it", { skip }, async () => {
  // Act: a real run of the one TV-tagged fixture flow.
  const outcome = await maestroAdapter().run({
    root: appRoot, tests: [], env: { ...process.env } as Record<string, string>, controls: defaultControls, platforms: ["android-tv"],
  });

  // Assert: the browse flow, tagged android-tv. Its status depends on the app installed on the device.
  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.results[0].platform, "android-tv");
  assert.equal(outcome.results[0].file, ".maestro/browse.yaml");
});
