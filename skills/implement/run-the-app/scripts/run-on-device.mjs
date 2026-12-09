// Device path for run-the-app: parse the device log into evidence error lists.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ANDROID_TAGS = new Set(['ReactNativeJS', 'ReactNative', 'AndroidRuntime']);
const ANDROID_LINE = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([A-Z]) (\S+?):\s?(.*)$/;
const IOS_LINE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ ([A-Za-z]{1,2})\s+\S+\[[^\]]*\] \[com\.facebook\.react\.log:[^\]]*\] (.*)$/;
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
			if (!m || !['E', 'Er', 'F', 'Fa'].includes(m[1])) continue;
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

// Output of a command; a non-zero exit (or a missing tool) throws so a failed read is never mistaken for a clean log.
const run = (cmd, args) => {
	const out = spawnSync(cmd, args, { encoding: 'utf8' });
	if (out.error || out.status !== 0) throw new Error(`${cmd} failed`);
	return out.stdout;
};
// Same, for probes and best-effort lookups: a failure is an empty answer.
const tryRun = (cmd, args) => {
	try {
		return run(cmd, args);
	} catch {
		return '';
	}
};

const realProbe = { adb: () => tryRun('adb', ['devices']), simctl: () => tryRun('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']), host: process.platform };

const tool = (platform, device, args) =>
	platform === 'android' ? tryRun('adb', ['-s', device, ...args]) : tryRun('xcrun', ['simctl', ...args]);

const pad = (n) => String(n).padStart(2, '0');

// The device clock, in the format its log tool takes for "since". The simulator shares the host clock.
const clock = async (platform, device) => {
	if (platform === 'ios') {
		const d = new Date();
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	}
	// One quoted string: adb joins shell args with spaces, which would split the date format.
	return run('adb', ['-s', device, 'shell', "date '+%m-%d %H:%M:%S.000'"]).trim();
};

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
		if (!existsSync(path)) throw new Error('simctl screenshot wrote no file');
		return;
	}
	const shot = spawnSync('adb', ['-s', device, 'exec-out', 'screencap', '-p']);
	if (shot.status !== 0) throw new Error('adb screencap failed');
	writeFileSync(path, shot.stdout);
}

const environment = async (platform, device) =>
	platform === 'android'
		? { os: `Android ${tryRun('adb', ['-s', device, 'shell', 'getprop', 'ro.build.version.release']).trim()}`, model: tryRun('adb', ['-s', device, 'shell', 'getprop', 'ro.product.model']).trim() }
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
	const beginFile = join(dir, `begin-${opts.slug}.json`);
	if (opts.begin) {
		try {
			const begin = await runner.clock(opts.platform, device);
			if (!begin) throw new Error('the device returned no clock');
			mkdirSync(dir, { recursive: true });
			writeFileSync(beginFile, JSON.stringify({ platform: opts.platform, begin }) + '\n');
		} catch (error) {
			evidence.step = 'begin';
			evidence.reason = `begin: ${error.message}`;
		}
		return;
	}
	if (!existsSync(beginFile)) {
		evidence.step = 'begin';
		evidence.reason = `begin: no begin file for slug ${opts.slug}; run with --begin first`;
		return;
	}
	const { begin } = JSON.parse(readFileSync(beginFile, 'utf8'));
	try {
		Object.assign(evidence, parseDeviceLog(opts.platform, await runner.logSince(opts.platform, device, begin)));
	} catch (error) {
		evidence.step = 'log';
		evidence.reason = `log: ${error.message}`;
		return;
	}
	mkdirSync(dir, { recursive: true });
	try {
		await runner.screenshot(opts.platform, device, join(dir, `run-${opts.slug}.png`));
		evidence.screenshot = `.harness/evidence/run-${opts.slug}.png`;
	} catch (error) {
		evidence.step = 'screenshot';
		evidence.reason = `screenshot: ${error.message}`;
	}
	evidence.environment = { platform: opts.platform, ...(await runner.environment(opts.platform, device)) };
}
