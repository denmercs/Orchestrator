import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { median, noise, perfVerdict } from './bench.mjs';

test('median: middle of an odd set, mean of the middle two of an even set, input order ignored', () => {
	// Arrange / Act / Assert: unsorted input proves the helper sorts a copy
	assert.equal(median([30, 10, 20]), 20);
	assert.equal(median([40, 10, 30, 20]), 25);
});

test('noise: rounded to 1 decimal like the run times, so no float tail reaches the Evidence line', () => {
	// 10.3 - 10 is 0.3000000000000007 in floats, so half of it is 0.15000000000000036 unrounded
	assert.equal(noise([10, 10.3]), 0.2);
});

test('noise: half the min-to-max range, zero for identical runs', () => {
	assert.equal(noise([100, 120, 110]), 10);
	assert.equal(noise([50, 50, 50]), 0);
});

test('perfVerdict: faster only when the median gain is larger than the larger noise of the two sets', () => {
	// Arrange: a 100ms gain against noise of 20 (before) and 30 (after)
	const before = { median: 500, noise: 20 };
	// Act
	const clear = perfVerdict(before, { median: 400, noise: 30 });
	const edge = perfVerdict(before, { median: 470, noise: 30 });
	// Assert: 100 > 30 is faster; a gain of exactly the larger noise (30) is not
	assert.equal(clear.verdict, 'faster');
	assert.equal(edge.verdict, 'no-gain');
	// Assert: the larger noise is the bar, so the smaller before-noise alone would not decide it
	assert.equal(perfVerdict({ median: 500, noise: 5 }, { median: 480, noise: 25 }).verdict, 'no-gain');
});

test('perfVerdict: change is a signed percent of the before median; a slowdown is no-gain', () => {
	assert.equal(perfVerdict({ median: 200, noise: 1 }, { median: 150, noise: 1 }).change, -25);
	const slower = perfVerdict({ median: 200, noise: 1 }, { median: 250, noise: 1 });
	assert.equal(slower.change, 25);
	assert.equal(slower.verdict, 'no-gain');
});

const here = dirname(fileURLToPath(import.meta.url));
const bench = join(here, 'bench.mjs');
const slowBaseline = join(here, 'fixtures', 'slow-baseline.json');
const run = (...args) => spawnSync('node', [bench, ...args], { encoding: 'utf8' });
const dirs = [];
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), 'bench-'));
	dirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test('cli: --out records the command, run count, one ms value per run, the median, noise, sha and time', () => {
	// Arrange
	const out = join(tmp(), 'baseline.json');
	// Act
	const res = run('--runs', '3', '--out', out, '--', 'node', '-e', '');
	// Assert
	assert.equal(res.status, 0);
	const saved = JSON.parse(readFileSync(out, 'utf8'));
	assert.equal(saved.cmd, 'node -e ""');
	assert.equal(saved.runs, 3);
	assert.equal(saved.ms.length, 3);
	assert.ok(saved.ms.every((ms) => typeof ms === 'number' && ms > 0));
	assert.equal(saved.median, median(saved.ms));
	assert.equal(saved.noise, noise(saved.ms));
	assert.equal(typeof saved.sha, 'string');
	assert.ok(!Number.isNaN(Date.parse(saved.at)));
});

test('cli: a failing command exits 1', () => {
	const out = join(tmp(), 'baseline.json');
	const res = run('--runs', '3', '--out', out, '--', 'node', '-e', 'process.exit(1)');
	assert.equal(res.status, 1);
});

test('cli: --compare against a much slower baseline exits 0 and prints verdict=faster', () => {
	const res = run('--compare', slowBaseline);
	assert.equal(res.status, 0);
	assert.match(res.stdout, /^perf before=5000ms after=\S+ms change=-\d+\.\d% noise=\u00b1\S+ms verdict=faster$/m);
});

test('cli: --compare reruns the stored command and exits 1 with no-gain when it is not faster', () => {
	// Arrange: a baseline that claims 1ms for a command that really takes about 300ms
	const file = join(tmp(), 'baseline.json');
	const cmd = 'node -e "setTimeout(()=>{},300)"';
	writeFileSync(file, JSON.stringify({ cmd, runs: 3, ms: [1, 1, 1], median: 1, noise: 0, sha: 'x', at: new Date().toISOString() }));
	// Act
	const res = run('--compare', file);
	// Assert
	assert.equal(res.status, 1);
	assert.match(res.stdout, /before=1ms/);
	assert.match(res.stdout, /verdict=no-gain/);
	const after = Number(/after=([\d.]+)ms/.exec(res.stdout)?.[1]);
	assert.ok(after >= 250, `after=${after} shows the stored 300ms command was rerun`);
});

test('cli: without --runs it runs 7 times, even when other flags are given', () => {
	const out = join(tmp(), 'baseline.json');
	const res = run('--out', out, '--', 'node', '-e', '');
	assert.equal(res.status, 0);
	const saved = JSON.parse(readFileSync(out, 'utf8'));
	assert.equal(saved.runs, 7);
	assert.equal(saved.ms.length, 7);
	assert.ok(Number.isFinite(saved.median));
});

test('cli: a --runs that is not a positive integer exits 1 with the usage line and writes nothing', () => {
	for (const bad of ['0', '-2', 'abc', '1.5']) {
		const out = join(tmp(), 'baseline.json');
		const res = run('--runs', bad, '--out', out, '--', 'node', '-e', '');
		assert.equal(res.status, 1, `--runs ${bad}`);
		assert.match(res.stderr, /usage:/);
		assert.throws(() => readFileSync(out, 'utf8'));
	}
});

test('cli: the printed noise is rounded to 1 decimal', () => {
	// Arrange: a baseline whose stored noise carries a float tail
	const file = join(tmp(), 'baseline.json');
	writeFileSync(file, JSON.stringify({ cmd: 'node -e ""', runs: 3, ms: [9000, 9000, 9000], median: 9000, noise: 1.0500000000000007, sha: 'x', at: new Date().toISOString() }));
	// Act
	const res = run('--compare', file);
	// Assert
	assert.match(res.stdout, /noise=\u00b1\d+(\.\d)?ms /);
});
