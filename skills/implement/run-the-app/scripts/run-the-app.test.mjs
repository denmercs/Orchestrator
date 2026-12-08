import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verdict } from './run-the-app.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'run-the-app.mjs');

const clean = () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], blocked: [], reason: null });

test('verdict: empty lists and no reason is ok', () => {
	assert.equal(verdict(clean()), true);
});

test('verdict: a console error fails', () => {
	assert.equal(verdict({ ...clean(), consoleErrors: ['boom'] }), false);
});

test('verdict: a page error fails', () => {
	assert.equal(verdict({ ...clean(), pageErrors: ['TypeError: x'] }), false);
});

test('verdict: a failed request fails', () => {
	assert.equal(verdict({ ...clean(), failedRequests: [{ url: 'http://localhost/a.js', status: 404 }] }), false);
});

test('verdict: blocked requests alone never fail, and do not hide a real error', () => {
	const blocked = [{ url: 'https://ads.example/x' }];
	assert.equal(verdict({ ...clean(), blocked }), true);
	assert.equal(verdict({ ...clean(), blocked, consoleErrors: ['boom'] }), false);
});

test('verdict: a tooling reason fails even with empty lists', () => {
	assert.equal(verdict({ ...clean(), reason: 'open: connection refused' }), false);
});

test('tooling failure without Playwright: exit 1 and the evidence file names step launch', () => {
	// Arrange: an app root with no node_modules, so Playwright cannot be loaded
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	try {
		// Act
		const run = spawnSync(process.execPath, [SCRIPT, '--url', 'http://localhost:1/', '--slug', 't', '--root', root], { encoding: 'utf8' });
		// Assert: failure is reported, and the JSON is still written with the full shape
		assert.equal(run.status, 1);
		const file = join(root, '.harness', 'evidence', 'run-t.json');
		assert.equal(existsSync(file), true);
		const evidence = JSON.parse(readFileSync(file, 'utf8'));
		assert.equal(evidence.ok, false);
		assert.equal(evidence.step, 'launch');
		assert.match(evidence.reason, /playwright/i);
		for (const key of ['ok', 'reason', 'step', 'url', 'journey', 'waitFor', 'consoleErrors', 'pageErrors', 'failedRequests', 'blocked', 'screenshot', 'sha', 'environment', 'startedAt']) {
			assert.ok(key in evidence, `missing key ${key}`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// Browser tests need a real Chromium. CI installs one (so they really run there); locally they skip when none launches.
const browserProblem = await (async () => {
	try {
		const browser = await createRequire(join(REPO_ROOT, 'package.json'))('playwright-core').chromium.launch();
		await browser.close();
		return null;
	} catch (error) {
		return `no launchable Chromium (run: npx playwright-core install chromium-headless-shell): ${String(error).split('\n')[0]}`;
	}
})();
const browserTest = (name, fn) => test(name, { skip: browserProblem ?? false }, fn);

const PAGES = {
	'/clean': '<!doctype html><title>clean</title><div id=ready>ready</div>',
	'/delayed': '<!doctype html><title>delayed</title><script>setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<div id=ready>ready</div>"); }, 500)</script>',
	'/never': '<!doctype html><title>never</title><p>no ready marker here</p>',
	'/blocked': '<!doctype html><title>blocked</title><div id=ready>ready</div><script>fetch("http://blocked.invalid/x").catch(() => {})</script>',
	'/journey': '<!doctype html><title>journey</title><button id=go onclick="document.body.insertAdjacentHTML(\'beforeend\', \'<div id=revealed>revealed</div>\')">go</button>',
	'/dirty': '<!doctype html><title>dirty</title><div id=ready>ready</div><script src="/missing.js"></script><script>console.error("boom-marker")</script>',
};
const server = createServer((req, res) => {
	const page = PAGES[req.url ?? ''];
	res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
	res.end(page ?? 'not found');
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const BASE = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

/** Run the script against a fixture path; the app root is a temp git repo that borrows the repo's node_modules. */
async function runApp(path, extraArgs = [], files = {}) {
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
	symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'), 'junction');
	spawnSync('git', ['init', '-q'], { cwd: root });
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: root });
	const child = spawn(process.execPath, [SCRIPT, '--url', path.startsWith('http') ? path : BASE + path, '--slug', 't', '--root', root, '--timeout', '5000', ...extraArgs], { cwd: root });
	const status = await new Promise((done) => child.on('close', done));
	const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
	return { root, status, evidence };
}

browserTest('clean page: ok, with a screenshot, sha and the environment recorded', async () => {
	// Arrange + Act
	const { root, status, evidence } = await runApp('/clean', ['--wait-for', '#ready']);
	try {
		// Assert: verdict and exit code
		assert.equal(status, 0);
		assert.equal(evidence.ok, true);
		assert.equal(evidence.reason, null);
		// The screenshot is a real file named in the evidence, relative to the root
		assert.equal(evidence.screenshot, '.harness/evidence/run-t.png');
		assert.equal(existsSync(join(root, evidence.screenshot)), true);
		// Which commit and which environment the run saw
		assert.match(evidence.sha, /^[0-9a-f]{40}$/);
		assert.ok(evidence.environment.timeZone);
		assert.ok(evidence.environment.locale);
		assert.ok(evidence.environment.viewport.width > 0 && evidence.environment.viewport.height > 0);
		assert.ok(evidence.environment.browser);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('dirty page: console error and missing file are both named, ok is false', async () => {
	// Arrange + Act
	const { root, status, evidence } = await runApp('/dirty', ['--wait-for', '#ready']);
	try {
		// Assert
		assert.equal(status, 1);
		assert.equal(evidence.ok, false);
		assert.ok(evidence.consoleErrors.some((text) => text.includes('boom-marker')), 'console error missing');
		assert.ok(evidence.failedRequests.some((req) => req.url.endsWith('/missing.js') && req.status === 404), 'missing.js 404 not listed');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('delayed element: waits for #ready to appear and is ok, with step null', async () => {
	// Arrange + Act: #ready is inserted 500 ms after load, so the wait must really wait
	const { root, status, evidence } = await runApp('/delayed', ['--wait-for', '#ready']);
	try {
		// Assert
		assert.equal(status, 0);
		assert.equal(evidence.ok, true);
		assert.equal(evidence.step, null);
		assert.equal(evidence.reason, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('element never appears: fails at step wait and the reason names the selector', async () => {
	// Arrange + Act
	const { root, status, evidence } = await runApp('/never', ['--timeout', '1500', '--wait-for', '#ready']);
	try {
		// Assert
		assert.equal(status, 1);
		assert.equal(evidence.ok, false);
		assert.equal(evidence.step, 'wait');
		assert.match(evidence.reason, /^wait:/);
		assert.ok(evidence.reason.includes('#ready'), `reason should mention the selector: ${evidence.reason}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('unreachable url: fails at step open with an open: reason', async () => {
	// Arrange: a port that was free a moment ago and now has nothing listening
	const closed = createServer();
	await new Promise((done) => closed.listen(0, '127.0.0.1', done));
	const { port } = closed.address();
	await new Promise((done) => closed.close(done));
	// Act
	const { root, status, evidence } = await runApp(`http://127.0.0.1:${port}/`);
	try {
		// Assert
		assert.equal(status, 1);
		assert.equal(evidence.ok, false);
		assert.equal(evidence.step, 'open');
		assert.match(evidence.reason, /^open:/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('blocked host: the request is recorded in blocked and is not a failed request', async () => {
	// Arrange + Act: the page fetches a host outside the allow list and swallows the rejection
	const { root, status, evidence } = await runApp('/blocked', ['--wait-for', '#ready']);
	try {
		// Assert: we aborted it ourselves, so it is blocked, not a product failure
		assert.equal(status, 0);
		assert.equal(evidence.ok, true);
		assert.ok(evidence.blocked.some((entry) => entry.url === 'http://blocked.invalid/x'), `blocked: ${JSON.stringify(evidence.blocked)}`);
		assert.deepEqual(evidence.failedRequests, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('journey: runs the module against the page and records its path', async () => {
	// Arrange: the journey clicks the button and waits for the text it reveals
	const journey = "import { writeFileSync } from 'node:fs'; export default async (page, { url }) => { await page.click('#go'); await page.waitForSelector('#revealed'); writeFileSync('journey-ran.txt', url); };";
	// Act: no --wait-for, the journey is the wait
	const { root, status, evidence } = await runApp('/journey', ['--journey', 'journey.mjs'], { 'journey.mjs': journey });
	try {
		// Assert
		assert.equal(status, 0);
		assert.equal(evidence.ok, true);
		assert.equal(evidence.journey, 'journey.mjs');
		// The journey really ran, with the page url (it writes a marker relative to the cwd, which is the app root)
		assert.equal(readFileSync(join(root, 'journey-ran.txt'), 'utf8'), BASE + '/journey');
		assert.equal(evidence.step, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

browserTest('journey that throws: fails at step journey with a journey: reason', async () => {
	// Arrange
	const journey = "export default async () => { throw new Error('journey-boom'); };";
	// Act
	const { root, status, evidence } = await runApp('/journey', ['--journey', 'journey.mjs'], { 'journey.mjs': journey });
	try {
		// Assert
		assert.equal(status, 1);
		assert.equal(evidence.ok, false);
		assert.equal(evidence.step, 'journey');
		assert.match(evidence.reason, /^journey:/);
		assert.ok(evidence.reason.includes('journey-boom'));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
