import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { maestroAdapter, parseJunit } from "./maestro.ts";
import type { MaestroSpawnRequest } from "./maestro.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Platform, RunRequest } from "./types.ts";

const fixtures = join(import.meta.dirname, "fixtures");

test("the maestro adapter declares an e2e layer on ios and android", () => {
  // Arrange and act
  const adapter = maestroAdapter();

  // Assert
  assert.equal(adapter.name, "maestro");
  assert.equal(adapter.layer, "e2e");
  assert.deepEqual(adapter.platforms, ["ios", "android"]);
  // The core only hands flow keys to, and calls on an empty selection, an adapter that sets this.
  assert.equal(adapter.selectsByFlowKey, true);
});

test("detect is true for a repo with a .maestro folder of flows and false for one without", async () => {
  // Arrange
  const adapter = maestroAdapter();

  // Act and assert: a positive and a negative case, so neither can pass by default.
  assert.equal(await adapter.detect(join(fixtures, "maestro-app")), true);
  assert.equal(await adapter.detect(join(fixtures, "vitest-app")), false);
  assert.equal(await adapter.detect(join(fixtures, "no-such-app")), false);
});

const root = join(fixtures, "maestro-app");
const request = (platforms?: Platform[]): RunRequest => ({ root, tests: [], env: {}, controls: defaultControls, platforms });
const devices = async (platform: Platform) => `${platform}-device-1`;
const recorded = (platform: Platform) => readFileSync(join(fixtures, `maestro-${platform}-report.xml`), "utf8");

test("run gives one result per flow per platform from the recorded reports, with the failing step as the message", async () => {
  // Arrange: the spawn seam replays each platform's recording and notes which device it was asked to use.
  const asked: Pick<MaestroSpawnRequest, "platform" | "device">[] = [];
  const adapter = maestroAdapter({
    devices,
    spawn: async ({ platform, device }) => {
      asked.push({ platform, device });
      return recorded(platform);
    },
  });

  // Act
  const outcome = await adapter.run(request());

  // Assert: six results, each tagged with its platform, flow file and a platform-suffixed name.
  assert.deepEqual(asked, [
    { platform: "ios", device: "ios-device-1" },
    { platform: "android", device: "android-device-1" },
  ]);
  const summary = outcome.results.map(({ platform, file, flow, line, name, status, message }) => ({ platform, file, flow, line, name, status, message }));
  assert.deepEqual(summary, [
    { platform: "ios", file: ".maestro/checkout.yaml", flow: "checkout", line: 1, name: "checkout [ios]", status: "passed", message: undefined },
    { platform: "ios", file: ".maestro/login.yaml", flow: "login", line: 1, name: "login [ios]", status: "failed", message: 'Assertion is false: "Welcome back" is visible' },
    { platform: "ios", file: ".maestro/settings.yaml", flow: "settings", line: 1, name: "settings [ios]", status: "passed", message: undefined },
    { platform: "android", file: ".maestro/checkout.yaml", flow: "checkout", line: 1, name: "checkout [android]", status: "failed", message: "Element not found: Text matching regex: Place order & pay" },
    { platform: "android", file: ".maestro/login.yaml", flow: "login", line: 1, name: "login [android]", status: "passed", message: undefined },
    { platform: "android", file: ".maestro/settings.yaml", flow: "settings", line: 1, name: "settings [android]", status: "failed", message: 'Assertion is false: "Order updates" is visible' },
  ]);
  assert.deepEqual(outcome.coverage, []);
  // The duration is the sum of the testcase times of both recordings, in ms.
  assert.equal(outcome.durationMs, Math.round((14.2 + 9.7 + 7.5 + 15.3 + 10.1 + 14.7) * 1000));
});

test("run keeps only the requested platforms the adapter declares", async () => {
  // Arrange
  const seen: Platform[] = [];
  const adapter = maestroAdapter({ devices, spawn: async ({ platform }) => (seen.push(platform), recorded(platform)) });

  // Act: tvos is not a platform this adapter runs, so only android runs.
  const outcome = await adapter.run(request(["android", "tvos"]));

  // Assert
  assert.deepEqual(seen, ["android"]);
  assert.deepEqual([...new Set(outcome.results.map((r) => r.platform))], ["android"]);
});

test("a report that is not JUnit throws an OrchestratorConfigError", async () => {
  // Arrange
  const adapter = maestroAdapter({ devices, spawn: async () => "Flow failed: no device attached" });

  // Act and assert
  await assert.rejects(adapter.run(request(["ios"])), OrchestratorConfigError);
});

test("a platform with no device is reported as not tested and nothing is spawned for it", async () => {
  // Arrange: no booted ios device; the spawn seam counts its calls.
  let spawned = 0;
  const adapter = maestroAdapter({ devices: async () => undefined, spawn: async () => (spawned++, "") });

  // Act
  const outcome = await adapter.run(request(["ios"]));

  // Assert: no results, the platform is named with its reason, and maestro never started.
  assert.deepEqual(outcome.results, []);
  assert.deepEqual(outcome.notTested, [{ platform: "ios", reason: "no device" }]);
  assert.equal(spawned, 0);
});

test("when only one platform has a device, its results come back and the other is not tested", async () => {
  // Arrange: android has a device, ios does not.
  const seen: Platform[] = [];
  const adapter = maestroAdapter({
    devices: async (platform) => (platform === "android" ? "android-device-1" : undefined),
    spawn: async ({ platform }) => (seen.push(platform), recorded(platform)),
  });

  // Act
  const outcome = await adapter.run(request());

  // Assert
  assert.deepEqual(seen, ["android"]);
  assert.equal(outcome.results.length, 3);
  assert.deepEqual([...new Set(outcome.results.map((r) => r.platform))], ["android"]);
  assert.deepEqual(outcome.notTested, [{ platform: "ios", reason: "no device" }]);
});

test("run leaves notTested off the outcome when every platform had a device", async () => {
  // Arrange
  const adapter = maestroAdapter({ devices, spawn: async ({ platform }) => recorded(platform) });

  // Act
  const outcome = await adapter.run(request());

  // Assert
  assert.equal("notTested" in outcome, false);
});

test("run hands spawn only the selected flows plus the flows with no twin, and every flow without a flow filter", async () => {
  // Arrange
  const handed: string[][] = [];
  const adapter = maestroAdapter({
    devices,
    spawn: async ({ platform, flows }) => {
      handed.push(flows);
      return recorded(platform);
    },
  });

  // Act: a selected run with checkout selected; login has a twin but is not selected, settings has no twin.
  await adapter.run({ ...request(["ios"]), flows: { selected: ["checkout"], twinned: ["checkout", "login"] } });
  await adapter.run(request(["ios"]));

  // Assert
  assert.deepEqual(handed, [
    [".maestro/checkout.yaml", ".maestro/settings.yaml"],
    [".maestro/checkout.yaml", ".maestro/login.yaml", ".maestro/settings.yaml"],
  ]);
});

test("an explicit run naming only a Playwright spec spawns no flows, and one naming a flow runs just that flow", async () => {
  // Arrange: the spawn seam notes the flows it is handed.
  const handed: string[][] = [];
  const adapter = maestroAdapter({ devices, spawn: async ({ platform, flows }) => (handed.push(flows), recorded(platform)) });

  // Act: first a Playwright-only list, then a list naming one flow (with a line suffix).
  const none = await adapter.run({ ...request(["ios"]), tests: ["e2e/cart.spec.ts:5"] });
  await adapter.run({ ...request(["ios"]), tests: ["e2e/cart.spec.ts:5", ".maestro/login.yaml:1"] });

  // Assert: nothing ran for the spec; only the named flow ran in the second call.
  assert.deepEqual(none.results, []);
  assert.deepEqual(handed, [[".maestro/login.yaml"]]);
});

test("a selected run where every flow has an unselected web twin spawns nothing and returns no results", async () => {
  // Arrange: the spawn seam counts calls.
  let spawned = 0;
  const adapter = maestroAdapter({ devices, spawn: async ({ platform }) => (spawned++, recorded(platform)) });

  // Act: all three flows are twinned, none selected.
  const outcome = await adapter.run({ ...request(["ios"]), flows: { selected: [], twinned: ["checkout", "login", "settings"] } });

  // Assert
  assert.equal(spawned, 0);
  assert.deepEqual(outcome.results, []);
});

test("run starts maestro on the device with a junit report and the pinned controls as -e arguments, and reports each control as pinned or not", async () => {
  // Arrange: the process seam captures the args and writes a recording where --output points.
  const calls: string[][] = [];
  const adapter = maestroAdapter({
    devices,
    spawnProcess: async (args) => {
      calls.push(args);
      writeFileSync(args[args.indexOf("--output") + 1], recorded("ios"));
    },
  });

  // Act
  const outcome = await adapter.run({ ...request(["ios"]), controls: { ...defaultControls, locale: "fr-FR", timeZone: "Europe/Paris", clock: "2026-02-03T04:05:06.000Z", seed: 42 } });

  // Assert: device, format and one -e per launch-argument control.
  const args = calls[0];
  assert.equal(args[args.indexOf("--device") + 1], "ios-device-1");
  assert.equal(args[args.indexOf("--format") + 1], "junit");
  const env = args.flatMap((arg, i) => (args[i - 1] === "-e" ? [arg] : []));
  assert.deepEqual(env, ["TESTORCH_LOCALE=fr-FR", "TESTORCH_TIME_ZONE=Europe/Paris", "TESTORCH_CLOCK=2026-02-03T04:05:06.000Z", "TESTORCH_SEED=42"]);
  assert.equal(outcome.results.length, 3);
  // Assert: every control is listed, pinned or with the reason it is not.
  assert.deepEqual(outcome.pins, [
    {
      platform: "ios",
      pins: [
        "seed passed as -e TESTORCH_SEED",
        "clock passed as -e TESTORCH_CLOCK",
        "locale passed as -e TESTORCH_LOCALE",
        "time zone passed as -e TESTORCH_TIME_ZONE",
        "device locale and time zone not pinned: the adapter does not change device settings",
        "browser not pinned: no browser on a device",
        "viewport not pinned: no browser on a device",
        "hosts not pinned: no host block on a device",
      ],
    },
  ]);
});

test("a renamed flow with a .yml extension maps back to its own file, by the yaml name", async () => {
  // Arrange: a flow file checkout.yml whose config name is "Checkout happy path", which Maestro reports as the testcase id.
  const repo = mkdtempSync(join(tmpdir(), "maestro-renamed-"));
  mkdirSync(join(repo, ".maestro"));
  writeFileSync(join(repo, ".maestro", "checkout.yml"), "appId: com.example.shop\nname: Checkout happy path\n---\n- launchApp\n");
  const report = `<testsuites><testsuite><testcase id="Checkout happy path" name="Checkout happy path" time="1"/></testsuite></testsuites>`;
  const adapter = maestroAdapter({ devices, spawn: async () => report });

  // Act
  const outcome = await adapter.run({ ...request(["ios"]), root: repo });

  // Assert: the file is the one that exists, with its real extension, so its flow key is "checkout".
  assert.deepEqual(outcome.results.map((r) => r.file), [".maestro/checkout.yml"]);
});

test("parseJunit reads a skipped testcase, a CDATA failure body and a failure with only a message attribute", () => {
  // Arrange
  const xml = `<testsuites><testsuite>
    <testcase id="a" name="a" time="1"><skipped/></testcase>
    <testcase id="b" name="b" time="1"><failure><![CDATA[Element <Pay> & friends not found]]></failure></testcase>
    <testcase id="c" name="c" time="1"><failure message="Timed out waiting for &quot;Done&quot;"/></testcase>
  </testsuite></testsuites>`;

  // Act
  const cases = parseJunit(xml).map(({ key, status, message }) => ({ key, status, message }));

  // Assert
  assert.deepEqual(cases, [
    { key: "a", status: "skipped", message: undefined },
    { key: "b", status: "failed", message: "Element <Pay> & friends not found" },
    { key: "c", status: "failed", message: 'Timed out waiting for "Done"' },
  ]);
});
