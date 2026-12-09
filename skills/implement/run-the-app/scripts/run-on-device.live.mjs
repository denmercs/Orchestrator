import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pickDevice } from './run-on-device.mjs';

// Live check against a real booted device. Run with `npm run test:live`; never part of `npm test` or CI.
const script = join(dirname(fileURLToPath(import.meta.url)), 'run-the-app.mjs');

const out = (cmd, args) => {
	const r = spawnSync(cmd, args, { encoding: 'utf8' });
	return r.status === 0 ? r.stdout : '';
};
const probe = { adb: () => out('adb', ['devices']), simctl: () => out('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']), host: process.platform };

// The first platform with a booted device: android, else ios.
let platform;
for (const candidate of ['android', 'ios']) {
	if (await pickDevice(candidate, {}, probe)) {
		platform = candidate;
		break;
	}
}
const skip = platform ? false : 'no booted Android emulator or iOS simulator (iOS needs macOS); boot one and run again';
if (skip) console.log(`run-on-device.live.mjs skipped: ${skip}`);

test('begin then finish on the first booted device writes V1 evidence with platform, empty requests and no device id', { skip }, async () => {
	// Arrange: an empty root so the evidence lands in a throwaway folder
	const root = mkdtempSync(join(tmpdir(), 'run-on-device-live-'));
	const run = (...extra) => spawnSync(process.execPath, [script, '--platform', platform, '--slug', 'live', '--root', root, ...extra], { encoding: 'utf8' });
	try {
		// Act
		assert.equal(run('--begin').status, 0);
		const finish = run();
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-live.json'), 'utf8'));
		// Assert: V1's keys plus platform; the device cannot see requests, and the id stays out of the file
		assert.equal(finish.status, evidence.ok ? 0 : 1);
		assert.equal(evidence.platform, platform);
		assert.ok(Array.isArray(evidence.consoleErrors) && Array.isArray(evidence.pageErrors));
		assert.deepEqual(evidence.failedRequests, []);
		assert.deepEqual(evidence.blocked, []);
		assert.equal(evidence.environment.platform, platform);
		assert.ok(!('device' in evidence.environment) && !('id' in evidence.environment));
		assert.equal(evidence.screenshot, '.harness/evidence/run-live.png');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
