// Perf bench for the perf playbook.
//
// Usage:
//   node bench.mjs [--runs N] --out FILE -- <cmd...>   measure (1 warm-up, N runs, default 7) and write the baseline
//   node bench.mjs --compare FILE                      rerun the baseline's command and print the verdict (exit 1 on no-gain)
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const round1 = (n) => Math.round(n * 10) / 10;

// Middle value of the sorted runs; the mean of the middle two when the count is even.
export function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Spread of a set of runs: half the min-to-max range.
export function noise(values) {
	return round1((Math.max(...values) - Math.min(...values)) / 2);
}

// `before` and `after` are baseline-shaped ({ median, noise }). Faster only when the gain beats the larger noise.
export function perfVerdict(before, after) {
	const gain = before.median - after.median;
	const change = (-gain / before.median) * 100;
	const verdict = gain > Math.max(before.noise, after.noise) ? 'faster' : 'no-gain';
	return { verdict, change, gain };
}

const USAGE = 'usage: bench.mjs [--runs N] --out FILE -- <cmd...> | bench.mjs --compare FILE';

const quote = (arg) => (/^[\w./=:@%+-]+$/.test(arg) ? arg : JSON.stringify(arg));

// One run of the shell command; returns elapsed ms (1 decimal) or null when it failed.
function timeOnce(cmd) {
	const start = process.hrtime.bigint();
	const res = spawnSync(cmd, { shell: true, stdio: 'ignore' });
	const ms = Number(process.hrtime.bigint() - start) / 1e6;
	return res.status === 0 ? round1(ms) : null;
}

// Warm-up run once, then `runs` timed runs. Returns null if any run (warm-up included) failed.
function measure(cmd, runs) {
	if (timeOnce(cmd) === null) return null;
	const ms = [];
	for (let i = 0; i < runs; i++) {
		const t = timeOnce(cmd);
		if (t === null) return null;
		ms.push(t);
	}
	return { cmd, runs, ms, median: median(ms), noise: noise(ms) };
}

function gitSha() {
	const res = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
	return res.status === 0 ? res.stdout.trim() : 'unknown';
}

function main(argv) {
	const dash = argv.indexOf('--');
	const flags = dash === -1 ? argv : argv.slice(0, dash);
	const flag = (name) => {
		const at = flags.indexOf(name);
		return at === -1 ? undefined : flags[at + 1];
	};
	if (flags.includes('--compare')) {
		const before = JSON.parse(readFileSync(flag('--compare'), 'utf8'));
		const after = measure(before.cmd, before.runs);
		if (!after) {
			console.error(`perf: command failed: ${before.cmd}`);
			return 1;
		}
		const { verdict, change } = perfVerdict(before, after);
		const sign = change >= 0 ? '+' : '-';
		console.log(
			`perf before=${before.median}ms after=${after.median}ms change=${sign}${Math.abs(change).toFixed(1)}% noise=±${round1(Math.max(before.noise, after.noise))}ms verdict=${verdict}`,
		);
		return verdict === 'faster' ? 0 : 1;
	}
	const words = dash === -1 ? [] : argv.slice(dash + 1);
	if (!words.length) {
		console.error(USAGE);
		return 1;
	}
	const runs = Number(flag('--runs') ?? 7);
	if (!Number.isInteger(runs) || runs < 1) {
		console.error(USAGE);
		return 1;
	}
	const result = measure(words.map(quote).join(' '), runs);
	if (!result) {
		console.error('perf: command failed');
		return 1;
	}
	const record = { ...result, sha: gitSha(), at: new Date().toISOString() };
	const out = flag('--out');
	if (out) {
		mkdirSync(dirname(out), { recursive: true });
		writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
	}
	console.log(`perf median=${record.median}ms noise=±${record.noise}ms runs=${record.runs}`);
	return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) process.exitCode = main(process.argv.slice(2));
