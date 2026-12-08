import { execFile, spawn as spawnChild } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteForShell } from "./shell-args.ts";
import { OrchestratorConfigError } from "./types.ts";
import type { Controls, Platform, RunOutcome, RunRequest, RunnerAdapter, TestResult } from "./types.ts";

const flowPattern = /\.ya?ml$/;
const platforms: Platform[] = ["ios", "android", "android-tv"];

// Flows live directly in `.maestro/` at the repo root.
export const flowsDir = (root: string) => join(root, ".maestro");
const flowFiles = (root: string) => (existsSync(flowsDir(root)) ? readdirSync(flowsDir(root)).filter((file) => flowPattern.test(file)).sort() : []);

// One platform's run: the device to use and the flow files (relative to the root); returns the JUnit report text.
export type MaestroSpawnRequest = { root: string; platform: Platform; device: string; flows: string[]; env: RunRequest["env"]; controls: Controls };
export type MaestroSpawn = (request: MaestroSpawnRequest) => Promise<string>;
// Maestro exits non-zero when a flow fails, so only a failure to start is an error.
export type MaestroProcess = (args: string[], options: { cwd: string; env: RunRequest["env"] }) => Promise<void>;
// The id of a booted device for the platform, or undefined when there is none.
export type MaestroDevices = (platform: Platform) => Promise<string | undefined>;

const runProcess: MaestroProcess = (args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawnChild("maestro", quoteForShell(args, process.platform), { cwd, env, shell: process.platform === "win32", stdio: "ignore" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });

// The controls a flow can take as launch arguments (`launchApp: arguments:`), passed as Maestro `-e` env.
const launchEnv = ({ locale, timeZone, clock, seed }: Controls) => ({ TESTORCH_LOCALE: locale, TESTORCH_TIME_ZONE: timeZone, TESTORCH_CLOCK: clock, TESTORCH_SEED: String(seed) });

export const maestroArgs = (device: string, flows: string[], output: string, controls: Controls) => [
  "--device", device, "test", "--format", "junit", "--output", output,
  ...Object.entries(launchEnv(controls)).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
  ...flows,
];

// Every control, passed as a Maestro `-e` variable (a flow reads it in `launchApp: arguments:`) or with the reason it is not pinned.
const pinsFor = (): string[] => [
  ...[["seed", "SEED"], ["clock", "CLOCK"], ["locale", "LOCALE"], ["time zone", "TIME_ZONE"]].map(([control, key]) => `${control} passed as -e TESTORCH_${key}`),
  "device locale and time zone not pinned: the adapter does not change device settings",
  "browser not pinned: no browser on a device",
  "viewport not pinned: no browser on a device",
  "hosts not pinned: no host block on a device",
];

const spawnMaestroWith = (run: MaestroProcess): MaestroSpawn => async ({ root, device, flows, env, controls }) => {
  const dir = mkdtempSync(join(tmpdir(), "testorch-"));
  try {
    const output = join(dir, "report.xml");
    await run(maestroArgs(device, flows, output, controls), { cwd: root, env });
    try {
      return readFileSync(output, "utf8");
    } catch (error) {
      throw new OrchestratorConfigError(`maestro produced no usable report: ${(error as Error).message}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const capture = (command: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(command, args, (error, stdout) => resolve(error ? "" : stdout)));

// `ro.build.characteristics` is a comma list; a `tv` entry marks an Android TV.
export const androidPlatformOf = (characteristics: string): "android" | "android-tv" =>
  characteristics.split(",").map((entry) => entry.trim()).includes("tv") ? "android-tv" : "android";

// The first serial in state `device` (from `adb devices` output) whose platform matches.
export async function pickAndroidDevice(platform: Platform, adbDevicesOutput: string, getprop: (serial: string) => Promise<string>): Promise<string | undefined> {
  const serials = adbDevicesOutput.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter(([serial, state]) => serial && state === "device").map(([serial]) => serial);
  for (const serial of serials) if (androidPlatformOf(await getprop(serial)) === platform) return serial;
  return undefined;
}

// Android and Android TV: the first `adb devices` entry in state `device` with that platform. iOS: the first booted simulator, on macOS only.
const probeDevices: MaestroDevices = async (platform) => {
  if (platform === "android" || platform === "android-tv") {
    return pickAndroidDevice(platform, await capture("adb", ["devices"]), (serial) => capture("adb", ["-s", serial, "shell", "getprop", "ro.build.characteristics"]));
  }
  if (process.platform !== "darwin") return undefined;
  try {
    const listed = JSON.parse(await capture("xcrun", ["simctl", "list", "devices", "booted", "-j"])) as { devices: Record<string, { udid: string }[]> };
    return Object.values(listed.devices).flat()[0]?.udid;
  } catch {
    return undefined;
  }
};

const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
// One pass, so `&amp;lt;` decodes to `&lt;` and not `<`.
const decode = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (_, hex, dec, name) => (name ? entities[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec))));
const unCdata = (text: string) => text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) => inner.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));

const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)].map(([, key, value]) => [key, decode(value)]));

type Testcase = { key: string; name: string; status: TestResult["status"]; message?: string; seconds: number };

// A small reader for Maestro's JUnit: each `testcase` with its attributes and any `failure` / `skipped` child.
export function parseJunit(xml: string): Testcase[] {
  if (!/<testsuites?\b/.test(xml)) throw new OrchestratorConfigError(`maestro produced no usable report: not JUnit XML (${xml.slice(0, 80).trim()})`);
  return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, tag, body = ""]) => {
    const attrs = attributes(tag);
    const failure = /<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    const skipped = /<skipped\b/.test(body) || attrs.status === "SKIPPED";
    const failed = !!failure || attrs.status === "FAILED";
    const text = failure ? decode(unCdata(failure[2] ?? "")).trim() || attributes(failure[1]).message : undefined;
    const key = attrs.id ?? attrs.name ?? "";
    return { key, name: attrs.name ?? key, status: failed ? "failed" : skipped ? "skipped" : "passed", message: text, seconds: Number(attrs.time ?? 0) || 0 };
  });
}

// The `name:` in a flow's config section (before `---`), which Maestro reports as the testcase id.
const flowName = (root: string, file: string) => {
  const config = readFileSync(join(flowsDir(root), file), "utf8").split(/^---\s*$/m)[0];
  return /^name:\s*(.+?)\s*$/m.exec(config)?.[1].replace(/^(["'])(.*)\1$/, "$2");
};

// The tags in a flow's config section (before `---`): `tags: [tv, smoke]` or a block list of `- tv` lines.
export const flowTags = (root: string, file: string): string[] => {
  const config = readFileSync(join(flowsDir(root), file), "utf8").split(/^---\s*$/m)[0];
  const unquote = (tag: string) => tag.trim().replace(/^(["'])(.*)\1$/, "$2");
  const inline = /^tags:[ \t]*\[(.*)\]/m.exec(config);
  if (inline) return inline[1].split(",").map(unquote).filter(Boolean);
  const block = /^tags:[ \t]*\r?\n((?:[ \t]*-[ \t]*.+\r?\n?)+)/m.exec(config);
  return block ? block[1].split(/\r?\n/).map((line) => unquote(line.replace(/^\s*-\s*/, ""))).filter(Boolean) : [];
};

// Maps a testcase back to the flow file that ran: by file base name, then by the yaml's `name:`; else the key as a .yaml.
const flowFileFor = (root: string, files: string[], testcase: { key: string; name: string }) => {
  const byBase = files.find((file) => [testcase.key, testcase.name].includes(file.replace(flowPattern, "")));
  const file = byBase ?? files.find((candidate) => [testcase.key, testcase.name].includes(flowName(root, candidate) ?? ""));
  return `.maestro/${file ?? `${testcase.key}.yaml`}`;
};

export type MaestroOptions = { spawn?: MaestroSpawn; spawnProcess?: MaestroProcess; devices?: MaestroDevices };

export function maestroAdapter({ spawn, spawnProcess, devices = probeDevices }: MaestroOptions = {}): RunnerAdapter {
  const spawnMaestro = spawn ?? spawnMaestroWith(spawnProcess ?? runProcess);
  return {
    name: "maestro",
    layer: "e2e",
    platforms,
    // The core hands this adapter the selected and twinned flow keys, and calls it even when no e2e test was selected.
    selectsByFlowKey: true,
    // A `.maestro/` folder holding at least one yaml flow.
    async detect(root) {
      return flowFiles(root).length > 0;
    },
    async run(request): Promise<RunOutcome> {
      const allFlows = flowFiles(request.root);
      // Without a request, android-tv is in scope only when the repo has a TV flow.
      const tvFlows = new Set(allFlows.filter((file) => flowTags(request.root, file).includes("tv")));
      const hasTvFlow = tvFlows.size > 0;
      const wanted = (request.platforms ?? platforms.filter((platform) => platform !== "android-tv" || hasTvFlow)).filter((platform) => platforms.includes(platform));
      const keyOf = (file: string) => file.replace(flowPattern, "");
      let flows: string[];
      if (request.flows || !request.tests.length) {
        // A flow runs when its key (file base name) is selected, or has no twin among the map's e2e tests; with no `flows` it is a full run.
        const { selected = [], twinned = [] } = request.flows ?? {};
        flows = allFlows.filter((file) => !request.flows || selected.includes(keyOf(file)) || !twinned.includes(keyOf(file))).map((file) => `.maestro/${file}`);
        // Every flow has an unselected web twin: nothing to run, and maestro would write no report.
        if (!flows.length) return { results: [], durationMs: 0, coverage: [] };
      } else {
        // An explicit run names its tests: only the `.maestro/` entries are flows, the rest (Playwright specs) are not ours.
        const named = request.tests.map((entry) => entry.replace(/\\/g, "/").replace(/:\d+$/, ""));
        flows = allFlows.map((file) => `.maestro/${file}`).filter((file) => named.includes(file));
        if (!flows.length) return { results: [], durationMs: 0, coverage: [] };
      }
      const results: TestResult[] = [];
      const notTested: { platform: Platform; reason: string }[] = [];
      const pins: { platform: Platform; pins: string[] }[] = [];
      let seconds = 0;
      for (const platform of wanted) {
        // An android-tv request on a repo with no TV-tagged flow at all: say so, rather than probing for a device.
        if (platform === "android-tv" && !hasTvFlow) {
          notTested.push({ platform, reason: "no tv flows" });
          continue;
        }
        // TV-tagged flows run only on android-tv; untagged flows only on ios and android.
        const platformFlows = flows.filter((flow) => tvFlows.has(flow.replace(/^\.maestro\//, "")) === (platform === "android-tv"));
        if (!platformFlows.length) {
          // A requested phone platform on a repo whose flows are all tv-tagged: say so (flows merely selected away stay silent).
          if (request.platforms && platform !== "android-tv" && tvFlows.size === allFlows.length) notTested.push({ platform, reason: "no phone flows" });
          continue;
        }
        const device = await devices(platform);
        if (!device) {
          notTested.push({ platform, reason: "no device" });
          continue;
        }
        const report = await spawnMaestro({ root: request.root, platform, device, flows: platformFlows, env: request.env, controls: request.controls });
        pins.push({ platform, pins: pinsFor() });
        for (const testcase of parseJunit(report)) {
          seconds += testcase.seconds;
          const file = flowFileFor(request.root, allFlows, testcase);
          results.push({
            file,
            flow: keyOf(file.slice(".maestro/".length)),
            line: 1,
            name: `${testcase.name} [${platform}]`,
            status: testcase.status,
            platform,
            durationMs: Math.round(testcase.seconds * 1000),
            ...(testcase.message ? { message: testcase.message } : {}),
          });
        }
      }
      return { results, durationMs: Math.round(seconds * 1000), coverage: [], ...(pins.length ? { pins } : {}), ...(notTested.length ? { notTested } : {}) };
    },
  };
}
