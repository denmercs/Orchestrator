import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { maestroAdapter } from "./maestro.ts";
import type { Platform } from "./types.ts";

// Live check of the Maestro spawn half. Run with `npm run test:live`; never part of `npm test` or CI.
const appRoot = join(import.meta.dirname, "fixtures", "maestro-app");
const platforms: Platform[] = ["android", "ios"];

const hasMaestro = (() => {
  try {
    execFileSync("maestro", ["--version"], { stdio: "ignore", shell: process.platform === "win32" });
    return true;
  } catch {
    return false;
  }
})();

// The first platform with a booted device, through the adapter's own probe (a platform without a device reports it).
async function bootedPlatform(): Promise<Platform | undefined> {
  if (!hasMaestro) return undefined;
  for (const platform of platforms) {
    const outcome = await maestroAdapter({ spawn: async () => "<testsuites/>" }).run({ root: appRoot, tests: [], env: {}, controls: defaultControls, platforms: [platform] });
    if (!outcome.notTested?.length) return platform;
  }
  return undefined;
}

const platform = await bootedPlatform();
const skip = platform ? false : hasMaestro ? "no booted Android emulator or iOS simulator; boot one and run again" : "`maestro` is not installed or not on PATH; install it from https://maestro.dev";
if (skip) console.log(`maestro.live.ts skipped: ${skip}`);

test("the real Maestro runs checkout.yaml on the first booted device and reports one result for it", { skip }, async () => {
  assert.ok(platform, "booted platform is missing");

  // Act: a real run of one fixture flow.
  const outcome = await maestroAdapter().run({
    root: appRoot, tests: [], env: { ...process.env } as Record<string, string>, controls: defaultControls, platforms: [platform],
    flows: { selected: ["checkout"], twinned: ["checkout", "login", "settings"] },
  });

  // Assert: the checkout flow, tagged with the platform. Its status depends on the app installed on the device.
  assert.equal(outcome.results.length, 1);
  assert.equal(outcome.results[0].platform, platform);
  assert.equal(outcome.results[0].file, ".maestro/checkout.yaml");
});
