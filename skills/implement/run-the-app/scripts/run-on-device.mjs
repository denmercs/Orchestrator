// Device path for run-the-app: parse the device log into evidence error lists.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ANDROID_TAGS = new Set(['ReactNativeJS', 'ReactNative', 'AndroidRuntime']);
const ANDROID_LINE = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([A-Z]) (\S+?):\s?(.*)$/;
const IOS_LINE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ (\w\w) \S+\[[^\]]*\] \[com\.facebook\.react\.log:[^\]]*\] (.*)$/;
const PAGE_ERROR = /^(Unhandled JS Exception|Fatal|Uncaught)|RedBox|LogBox/;

// A red-box, LogBox, uncaught or fatal message is a page error; any other error line is a console error.
const classify = (text, out) => (PAGE_ERROR.test(text) ? out.pageErrors : out.consoleErrors).push(text);

export function parseDeviceLog(platform, text) {
	const out = { consoleErrors: [], pageErrors: [] };
	let fatal = false;
	for (const line of text.split(/\r?\n/)) {
		if (platform === 'android') {
			const m = ANDROID_LINE.exec(line);
			if (!m || m[1] !== 'E' || !ANDROID_TAGS.has(m[2])) continue;
			const msg = m[3];
			if (m[2] !== 'AndroidRuntime') {
				if (/^Warning:/.test(msg) && !/LogBox|RedBox/.test(msg)) continue;
				classify(msg, out);
			} else if (msg.startsWith('FATAL EXCEPTION')) fatal = true;
			else if (fatal && !msg.startsWith('Process:')) {
				out.pageErrors.push(msg);
				fatal = false;
			}
		} else {
			const m = IOS_LINE.exec(line);
			if (!m || (m[1] !== 'Er' && m[1] !== 'Fa')) continue;
			classify(m[2], out);
		}
	}
	return out;
}

// Serials from `adb devices` output in state `device` (offline and unauthorized do not count).
const adbSerials = (output) =>
	output.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter(([serial, state]) => serial && state === 'device').map(([serial]) => serial);

// Env `RUN_THE_APP_DEVICE`, else the first booted device of that platform. iOS is macOS only.
// probe = { adb(), simctl(), host }: raw `adb devices` output, raw `simctl list devices booted -j` output, host OS.
export async function pickDevice(platform, env, probe) {
	if (env.RUN_THE_APP_DEVICE) return env.RUN_THE_APP_DEVICE;
	if (platform === 'android') return adbSerials(await probe.adb())[0];
	if (probe.host !== 'darwin') return undefined;
	try {
		return Object.values(JSON.parse(await probe.simctl()).devices).flat()[0]?.udid;
	} catch {
		return undefined;
	}
}

const run = (cmd, args) => {
	const out = spawnSync(cmd, args, { encoding: 'utf8' });
	return out.status === 0 ? out.stdout : '';
};

const realProbe = { adb: () => run('adb', ['devices']), simctl: () => run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']), host: process.platform };

const tool = (platform, device, args) =>
	platform === 'android' ? run('adb', ['-s', device, ...args]) : run('xcrun', ['simctl', ...args]);

// The device clock, in the format its log tool takes for "since".
const clock = async (platform, device) =>
	(platform === 'android'
		? run('adb', ['-s', device, 'shell', 'date', '+%m-%d %H:%M:%S.000'])
		: run('xcrun', ['simctl', 'spawn', device, 'date', '+%Y-%m-%d %H:%M:%S'])
	).trim();

// Device log since the begin mark: React tags only on Android, the React log subsystem on iOS.
export async function logSince(platform, device, mark) {
	if (platform === 'android') {
		return run('adb', ['-s', device, 'logcat', '-d', '-v', 'threadtime', '-T', mark, 'ReactNativeJS:V', 'ReactNative:V', 'AndroidRuntime:V', '*:S']);
	}
	return run('xcrun', ['simctl', 'spawn', device, 'log', 'show', '--style', 'compact', '--start', mark, '--predicate', 'subsystem == "com.facebook.react.log"']);
}

// Writes a PNG of the device screen to path.
export async function screenshot(platform, device, path) {
	if (platform === 'ios') {
		run('xcrun', ['simctl', 'io', device, 'screenshot', path]);
		return;
	}
	const shot = spawnSync('adb', ['-s', device, 'exec-out', 'screencap', '-p']);
	if (shot.status !== 0) throw new Error('adb screencap failed');
	writeFileSync(path, shot.stdout);
}

const environment = async (platform, device) =>
	platform === 'android'
		? { os: `Android ${run('adb', ['-s', device, 'shell', 'getprop', 'ro.build.version.release']).trim()}`, model: run('adb', ['-s', device, 'shell', 'getprop', 'ro.product.model']).trim() }
		: { os: `iOS ${tool(platform, device, ['getenv', device, 'SIMULATOR_RUNTIME_VERSION']).trim()}`, model: tool(platform, device, ['getenv', device, 'SIMULATOR_MODEL_IDENTIFIER']).trim() };

const realRunner = { clock, logSince, screenshot, environment };

// Fills evidence from the device. No booted device is not-ok evidence, not a crash.
// --begin stores the device clock; the finish call reads the log since it and captures a screenshot.
export async function runOnDevice(opts, root, evidence, probe = realProbe, runner = realRunner) {
	const device = await pickDevice(opts.platform, process.env, probe);
	if (!device) {
		evidence.step = 'device';
		evidence.reason = 'no device';
		return;
	}
	const dir = join(root, '.harness', 'evidence');
	const beginFile = join(dir, `run-${opts.slug}.begin.json`);
	if (opts.begin) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(beginFile, JSON.stringify({ platform: opts.platform, begin: await runner.clock(opts.platform, device) }) + '\n');
		return;
	}
	if (!existsSync(beginFile)) {
		evidence.step = 'begin';
		evidence.reason = `begin: no begin file for slug ${opts.slug}; run with --begin first`;
		return;
	}
	const { begin } = JSON.parse(readFileSync(beginFile, 'utf8'));
	Object.assign(evidence, parseDeviceLog(opts.platform, await runner.logSince(opts.platform, device, begin)));
	mkdirSync(dir, { recursive: true });
	await runner.screenshot(opts.platform, device, join(dir, `run-${opts.slug}.png`));
	evidence.screenshot = `.harness/evidence/run-${opts.slug}.png`;
	evidence.environment = { platform: opts.platform, ...(await runner.environment(opts.platform, device)) };
}
