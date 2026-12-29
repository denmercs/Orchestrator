import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDeviceLog, pickDevice, runOnDevice } from './run-on-device.mjs';
import { main } from './run-the-app.mjs';

const fixture = (name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');

test('android logcat: JS console errors and page errors are split, warnings and other apps ignored', () => {
	// Arrange: a recorded `adb logcat -d -v threadtime` with warnings, logs and another app's errors mixed in
	const text = fixture('android-logcat.txt');
	// Act
	const { consoleErrors, pageErrors } = parseDeviceLog('android', text);
	// Assert: only the JS console.error line is a console error
	assert.deepEqual(consoleErrors, ['Failed to load profile: Network request failed']);
	// Assert: LogBox, uncaught JS, red-box and the fatal exception are page errors, in log order
	assert.deepEqual(pageErrors, [
		'Warning: Each child in a list should have a unique "key" prop. (LogBox)',
		"Unhandled JS Exception: TypeError: undefined is not an object (evaluating 'user.name')",
		'RedBox: Invariant Violation: Text strings must be rendered within a <Text> component',
		"com.facebook.react.common.JavascriptException: ReferenceError: Property 'cart' doesn't exist",
	]);
});

test('ios log show: JS console errors and page errors are split, warnings and other apps ignored', () => {
	// Arrange: a recorded `simctl spawn log show --style compact` with warnings, logs and another app's errors mixed in
	const text = fixture('ios-log-show.txt');
	// Act
	const { consoleErrors, pageErrors } = parseDeviceLog('ios', text);
	// Assert
	assert.deepEqual(consoleErrors, ['Failed to load profile: Network request failed']);
	assert.deepEqual(pageErrors, [
		"Unhandled JS Exception: TypeError: undefined is not an object (evaluating 'user.name')",
		'RedBox: Invariant Violation: Text strings must be rendered within a <Text> component',
		'LogBox: Possible Unhandled Promise Rejection (id: 0): Error: boom',
		"Fatal: Uncaught JS Exception: ReferenceError: Property 'cart' doesn't exist",
	]);
});

test('ios log show: the one-letter E and F types are errors too, one-letter default types are not', () => {
	// Arrange: compact lines whose type column is a padded single letter
	const text = [
		'2026-12-08 10:15:03.020 E  ExampleApp[5120:9a1] [com.facebook.react.log:javascript] Failed to load profile',
		'2026-12-08 10:15:03.900 F  ExampleApp[5120:9a1] [com.facebook.react.log:javascript] Fatal: Uncaught JS Exception: boom',
		'2026-12-08 10:15:04.000 I  ExampleApp[5120:9a1] [com.facebook.react.log:javascript] just info',
	].join('\n');
	// Act
	const { consoleErrors, pageErrors } = parseDeviceLog('ios', text);
	// Assert
	assert.deepEqual(consoleErrors, ['Failed to load profile']);
	assert.deepEqual(pageErrors, ['Fatal: Uncaught JS Exception: boom']);
});

test('a clean log yields empty lists', () => {
	// Arrange + Act: an empty log on each platform
	const android = parseDeviceLog('android', '');
	const ios = parseDeviceLog('ios', '');
	// Assert
	assert.deepEqual(android, { consoleErrors: [], pageErrors: [] });
	assert.deepEqual(ios, { consoleErrors: [], pageErrors: [] });
});

// A fake probe: the raw output of `adb devices` and `simctl list devices booted -j`, and the host OS.
const probe = ({ adb = '', simctl = '{"devices":{}}', host = 'darwin' } = {}) => ({
	adb: async () => adb,
	simctl: async () => simctl,
	host,
});
const booted = (...ids) => JSON.stringify({ devices: { 'iOS-17-0': ids.map((udid) => ({ udid, state: 'Booted' })) } });

test('the env device wins over whatever the probe finds', async () => {
	// Arrange: a booted emulator exists, but the user named another device
	const p = probe({ adb: 'List of devices attached\nemu-1\tdevice\n' });
	// Act + Assert
	assert.equal(await pickDevice('android', { RUN_THE_APP_DEVICE: 'my-phone' }, p), 'my-phone');
	assert.equal(await pickDevice('ios', { RUN_THE_APP_DEVICE: 'my-sim' }, p), 'my-sim');
});

test('android: the first adb entry in state device is picked, offline and unauthorized are skipped', async () => {
	// Arrange
	const adb = 'List of devices attached\ndev-a\toffline\ndev-b\tunauthorized\ndev-c\tdevice\ndev-d\tdevice\n';
	// Act + Assert
	assert.equal(await pickDevice('android', {}, probe({ adb })), 'dev-c');
});

test('android: only offline or unauthorized devices, or none at all, means no device', async () => {
	// Arrange + Act + Assert: three listings that hold nothing usable
	assert.equal(await pickDevice('android', {}, probe({ adb: 'List of devices attached\ndev-a\toffline\ndev-b\tunauthorized\n' })), undefined);
	assert.equal(await pickDevice('android', {}, probe({ adb: 'List of devices attached\n\n' })), undefined);
	assert.equal(await pickDevice('android', {}, probe({ adb: '' })), undefined);
});

test('ios: the first booted simulator is picked from the simctl json', async () => {
	// Arrange: two simulators in the booted-only listing
	const p = probe({ simctl: booted('sim-1', 'sim-2') });
	// Act + Assert
	assert.equal(await pickDevice('ios', {}, p), 'sim-1');
});

test('ios: no booted simulator, or unreadable simctl output, means no device', async () => {
	// Arrange + Act + Assert: an empty booted list, then garbage
	assert.equal(await pickDevice('ios', {}, probe({ simctl: booted() })), undefined);
	assert.equal(await pickDevice('ios', {}, probe({ simctl: 'not json' })), undefined);
});

test('ios on a non-macOS host has no device even with a booted simulator listed', async () => {
	// Arrange: the probe would find a simulator, so only the host check can make this undefined
	const p = probe({ simctl: booted('sim-1'), host: 'win32' });
	// Act + Assert: the same probe on macOS finds it
	assert.equal(await pickDevice('ios', {}, p), undefined);
	assert.equal(await pickDevice('ios', {}, { ...p, host: 'darwin' }), 'sim-1');
});

// A fake device: a fixed clock, the recorded log (recording the mark it was asked for) and fixed screenshot bytes.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const fakeRunner = (logText) => {
	const asked = [];
	return {
		asked,
		clock: async () => '12-08 10:15:00.000',
		logSince: async (platform, device, mark) => {
			asked.push({ platform, device, mark });
			return logText;
		},
		screenshot: async (_platform, _device, path) => writeFileSync(path, PNG),
		environment: async () => ({ os: 'Android 14', model: 'Pixel 8' }),
	};
};
const androidProbe = probe({ adb: 'List of devices attached\nemu-1\tdevice\n' });
const blankEvidence = () => ({ ok: false, reason: null, step: null, platform: 'android', url: null, waitFor: null, consoleErrors: [], pageErrors: [], failedRequests: [], blocked: [], screenshot: null, environment: null });

test('begin records the device clock, then finish reads the log since it and fills the evidence', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: a device whose log holds the recorded errors
		const runner = fakeRunner(fixture('android-logcat.txt'));
		mkdirSync(join(root, '.harness', 'evidence'), { recursive: true });
		// Act: begin, then finish
		await runOnDevice({ platform: 'android', slug: 's', begin: true }, root, blankEvidence(), androidProbe, runner);
		const begun = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'begin-s.json'), 'utf8'));
		const evidence = blankEvidence();
		await runOnDevice({ platform: 'android', slug: 's', begin: false }, root, evidence, androidProbe, runner);
		// Assert: begin stored the clock and not the device id
		assert.equal(begun.platform, 'android');
		assert.equal(begun.begin, '12-08 10:15:00.000');
		assert.ok(!JSON.stringify(begun).includes('emu-1'));
		// Assert: the log was read since that mark, on the picked device
		assert.deepEqual(runner.asked, [{ platform: 'android', device: 'emu-1', mark: '12-08 10:15:00.000' }]);
		// Assert: errors come from the parsed log, the rest is V1's shape
		assert.deepEqual(evidence.consoleErrors, ['Failed to load profile: Network request failed']);
		assert.equal(evidence.pageErrors.length, 4);
		assert.deepEqual([evidence.failedRequests, evidence.blocked, evidence.url, evidence.waitFor], [[], [], null, null]);
		assert.equal(evidence.reason, null);
		assert.equal(evidence.step, null);
		// Assert: screenshot written and its path recorded, environment has no device id
		assert.equal(evidence.screenshot, '.harness/evidence/run-s.png');
		assert.deepEqual(readFileSync(join(root, evidence.screenshot)), PNG);
		assert.deepEqual(evidence.environment, { platform: 'android', os: 'Android 14', model: 'Pixel 8' });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('finish with a clean log has no errors and no failure reason', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: a device with an empty log, already begun
		const runner = fakeRunner('');
		await runOnDevice({ platform: 'android', slug: 's', begin: true }, root, blankEvidence(), androidProbe, runner);
		const evidence = blankEvidence();
		// Act
		await runOnDevice({ platform: 'android', slug: 's', begin: false }, root, evidence, androidProbe, runner);
		// Assert
		assert.deepEqual([evidence.consoleErrors, evidence.pageErrors, evidence.reason], [[], [], null]);
		assert.equal(evidence.screenshot, '.harness/evidence/run-s.png');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('finish without a begin file is a tooling failure that says to run --begin first', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: a device, but no begin file
		const runner = fakeRunner(fixture('android-logcat.txt'));
		const evidence = blankEvidence();
		// Act
		await runOnDevice({ platform: 'android', slug: 's', begin: false }, root, evidence, androidProbe, runner);
		// Assert: failure names the step and the fix; nothing was read or captured
		assert.equal(evidence.step, 'begin');
		assert.match(evidence.reason, /--begin/);
		assert.deepEqual(runner.asked, []);
		assert.equal(existsSync(join(root, '.harness', 'evidence', 'run-s.png')), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('begin with an empty device clock fails at step begin and writes no begin file', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: a device whose clock call produced nothing
		const runner = { ...fakeRunner(''), clock: async () => '' };
		const evidence = blankEvidence();
		// Act
		await runOnDevice({ platform: 'android', slug: 's', begin: true }, root, evidence, androidProbe, runner);
		// Assert
		assert.equal(evidence.step, 'begin');
		assert.match(evidence.reason, /clock/);
		assert.equal(existsSync(join(root, '.harness', 'evidence', 'begin-s.json')), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('a failed log read fails at step log instead of passing as a clean log', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: begun, then adb dies when the log is read
		const runner = fakeRunner('');
		await runOnDevice({ platform: 'android', slug: 's', begin: true }, root, blankEvidence(), androidProbe, runner);
		runner.logSince = async () => {
			throw new Error('adb failed');
		};
		const evidence = blankEvidence();
		// Act
		await runOnDevice({ platform: 'android', slug: 's', begin: false }, root, evidence, androidProbe, runner);
		// Assert
		assert.equal(evidence.step, 'log');
		assert.match(evidence.reason, /adb failed/);
		assert.equal(evidence.screenshot, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('a failed screenshot fails at step screenshot and keeps the errors read from the log', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: begun, a log with errors, and a screenshot call that throws
		const runner = fakeRunner(fixture('android-logcat.txt'));
		await runOnDevice({ platform: 'android', slug: 's', begin: true }, root, blankEvidence(), androidProbe, runner);
		runner.screenshot = async () => {
			throw new Error('adb screencap failed');
		};
		const evidence = blankEvidence();
		// Act
		await runOnDevice({ platform: 'android', slug: 's', begin: false }, root, evidence, androidProbe, runner);
		// Assert
		assert.equal(evidence.step, 'screenshot');
		assert.match(evidence.reason, /screencap/);
		assert.equal(evidence.screenshot, null);
		assert.equal(evidence.pageErrors.length, 4);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// Runs main on a fake device: begin, then finish. Returns the finish exit code and the evidence file as written.
const mainRun = async (runner, root) => {
	const device = { probe: androidProbe, runner };
	const argv = ['--platform', 'android', '--slug', 's', '--root', root];
	await main([...argv, '--begin'], device);
	const code = await main(argv, device);
	return { code, written: JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-s.json'), 'utf8')) };
};

test('main on a clean device log writes ok true with platform and V1 keys, and exits 0', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange + Act
		const { code, written } = await mainRun(fakeRunner(''), root);
		// Assert
		assert.equal(code, 0);
		assert.equal(written.ok, true);
		assert.equal(written.platform, 'android');
		for (const key of ['reason', 'step', 'url', 'waitFor', 'consoleErrors', 'pageErrors', 'failedRequests', 'blocked', 'screenshot', 'sha', 'environment']) {
			assert.ok(key in written, key);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('main on a device log with errors writes ok false with the errors, and exits 1', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange + Act
		const { code, written } = await mainRun(fakeRunner(fixture('android-logcat.txt')), root);
		// Assert
		assert.equal(code, 1);
		assert.equal(written.ok, false);
		assert.equal(written.pageErrors.length, 4);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('main with a failing log read writes ok false at step log and exits 1', async () => {
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-'));
	try {
		// Arrange: a device whose log read throws
		const runner = { ...fakeRunner(''), logSince: async () => { throw new Error('adb failed'); } };
		// Act
		const { code, written } = await mainRun(runner, root);
		// Assert
		assert.equal(code, 1);
		assert.equal(written.ok, false);
		assert.equal(written.step, 'log');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
