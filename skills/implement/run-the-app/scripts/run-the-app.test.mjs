import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
		const run = spawnSync(process.execPath, [SCRIPT, '--url', 'http://localhost:1/', '--slug', 't', '--wait-for', '#ready', '--root', root], { encoding: 'utf8' });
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

test('tree: the evidence carries the tree a commit of the same worktree gets, and the real index is untouched', () => {
	// Arrange: a repo with one commit, .harness/ excluded like the plugin does, and uncommitted work (unstaged edit + new file)
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
	try {
		git('init', '-q');
		writeFileSync(join(root, 'a.txt'), 'one\n');
		git('add', '-A');
		git('commit', '-q', '-m', 'init');
		mkdirSync(join(root, '.git', 'info'), { recursive: true });
		writeFileSync(join(root, '.git', 'info', 'exclude'), '.harness/\n');
		// the plugin's story folder already exists (and is ignored) when run-the-app takes the tree
		mkdirSync(join(root, '.harness'), { recursive: true });
		writeFileSync(join(root, '.harness', 'state.md'), '# story\n');
		writeFileSync(join(root, 'a.txt'), 'two\n');
		writeFileSync(join(root, 'b.txt'), 'new\n');
		const statusBefore = git('status', '--porcelain').stdout;
		// Act: run (no Playwright here, the evidence is still written), then commit the same worktree
		spawnSync(process.execPath, [SCRIPT, '--url', 'http://localhost:1/', '--slug', 't', '--wait-for', '#ready', '--root', root], { encoding: 'utf8' });
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
		const statusAfter = git('status', '--porcelain').stdout;
		git('add', '-A');
		git('commit', '-q', '-m', 'work');
		// Assert: the recorded tree is the committed tree (so it survives the commit the plugin makes), .harness/ is not in it,
		// and recording it did not stage anything
		assert.equal(evidence.tree, git('rev-parse', 'HEAD^{tree}').stdout.trim());
		assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD').stdout.includes('.harness'), false);
		assert.equal(statusAfter, statusBefore);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('tree: a tracked file that .gitignore matches stays in the recorded tree, as in the commit', () => {
	// Arrange: a force-added file under an ignored folder, then uncommitted work
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
	try {
		git('init', '-q');
		writeFileSync(join(root, '.gitignore'), 'dist/\n');
		mkdirSync(join(root, 'dist'));
		writeFileSync(join(root, 'dist', 'a.js'), 'one\n');
		git('add', '-A');
		git('add', '-f', 'dist/a.js');
		git('commit', '-q', '-m', 'init');
		mkdirSync(join(root, '.git', 'info'), { recursive: true });
		writeFileSync(join(root, '.git', 'info', 'exclude'), '.harness/\n');
		mkdirSync(join(root, '.harness'), { recursive: true });
		writeFileSync(join(root, '.harness', 'state.md'), '# story\n');
		writeFileSync(join(root, 'b.txt'), 'new\n');
		// Act
		spawnSync(process.execPath, [SCRIPT, '--url', 'http://localhost:1/', '--slug', 't', '--wait-for', '#ready', '--root', root], { encoding: 'utf8' });
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
		git('add', '-A');
		git('commit', '-q', '-m', 'work');
		// Assert: the tree still matches what the commit made, so the evidence is not stale
		assert.equal(evidence.tree, git('rev-parse', 'HEAD^{tree}').stdout.trim());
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
	'/late': '<!doctype html><title>late</title><script>setTimeout(() => { document.body.insertAdjacentHTML("beforeend", "<div id=ready>ready</div>"); fetch("/late-missing"); }, 500)</script>',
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
	// Like a real app repo: the borrowed node_modules is ignored, so the tree hash does not walk it
	writeFileSync(join(root, '.git', 'info', 'exclude'), 'node_modules\n.harness/\n');
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: root });
	const child = spawn(process.execPath, [SCRIPT, '--url', path.startsWith('http') ? path : BASE + path, '--slug', 't', '--root', root, '--timeout', '5000', ...extraArgs], { cwd: root });
	const status = await new Promise((done) => child.on('close', done));
	try {
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
		return { root, status, evidence };
	} catch (error) {
		// The script crashed before writing its JSON: do not leave the temp root behind
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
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

browserTest('delayed element: the wait is real, so what the page does right after it appears is captured', async () => {
	// Arrange + Act: #ready and a fetch of a missing file happen together after 500 ms
	const { root, evidence } = await runApp('/late', ['--wait-for', '#ready']);
	try {
		// Assert: the 404 is only seen when the script really waited for #ready and kept the page open to collect
		assert.ok(evidence.failedRequests.some((req) => req.url.endsWith('/late-missing') && req.status === 404), JSON.stringify(evidence.failedRequests));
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
		// The failure keeps the evidence that explains it: a screenshot and the environment
		assert.equal(evidence.screenshot, '.harness/evidence/run-t.png');
		assert.equal(existsSync(join(root, evidence.screenshot)), true);
		assert.ok(evidence.environment.browser);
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
	const { root, status, evidence } = await runApp(`http://127.0.0.1:${port}/`, ['--wait-for', '#ready']);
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

browserTest('journey that never finishes: fails at step journey with a time-limit reason', async () => {
	// Arrange: a journey awaiting something that never happens
	const journey = 'export default () => new Promise(() => {});';
	// Act
	const { root, status, evidence } = await runApp('/journey', ['--timeout', '1000', '--journey', 'journey.mjs'], { 'journey.mjs': journey });
	try {
		// Assert
		assert.equal(status, 1);
		assert.equal(evidence.step, 'journey');
		assert.match(evidence.reason, /^journey: .*did not finish within 1000 ms/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Run the script with only argument problems in play: it exits before launching, so no browser is needed. */
function usageRun(args) {
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	try {
		const run = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
		return { run, wroteEvidence: existsSync(join(root, '.harness')) };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('usage: neither --wait-for nor --journey is a usage error, not a blank-page pass', () => {
	// Act
	const { run, wroteEvidence } = usageRun(['--url', 'http://localhost:1/', '--slug', 't']);
	// Assert: exit 2, says what to give, and no evidence is written
	assert.equal(run.status, 2);
	assert.match(run.stderr, /--wait-for/);
	assert.equal(wroteEvidence, false);
});

test('usage: an invalid --url is a usage error, not a launch failure', () => {
	// Act
	const { run, wroteEvidence } = usageRun(['--url', 'not a url', '--slug', 't', '--wait-for', '#ready']);
	// Assert
	assert.equal(run.status, 2);
	assert.match(run.stderr, /--url/);
	assert.equal(wroteEvidence, false);
});

test('usage: a --slug that could leave .harness/evidence is refused', () => {
	// Act
	const { run, wroteEvidence } = usageRun(['--url', 'http://localhost:1/', '--slug', '../../x', '--wait-for', '#ready']);
	// Assert
	assert.equal(run.status, 2);
	assert.match(run.stderr, /--slug/);
	assert.equal(wroteEvidence, false);
});

// Run the script with a PATH that holds no adb or git, and no device pinned by env.
function runWithoutTools(args, root) {
	const bare = mkdtempSync(join(tmpdir(), 'run-the-app-bare-'));
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|run_the_app_device)$/i.test(key)));
	try {
		return spawnSync(process.execPath, [SCRIPT, ...args, '--root', root], { encoding: 'utf8', env: { ...env, PATH: bare } });
	} finally {
		rmSync(bare, { recursive: true, force: true });
	}
}

test('device: no adb on the machine writes not-ok evidence naming platform android and step device', () => {
	// Arrange: an app root and a PATH without adb; --platform needs no --url
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	try {
		// Act
		const run = runWithoutTools(['--platform', 'android', '--slug', 't'], root);
		// Assert: exit 1, and the JSON still has V1's keys plus platform
		assert.equal(run.status, 1, run.stderr);
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
		assert.equal(evidence.ok, false);
		assert.equal(evidence.reason, 'no device');
		assert.equal(evidence.step, 'device');
		assert.equal(evidence.platform, 'android');
		for (const key of ['ok', 'reason', 'step', 'url', 'journey', 'waitFor', 'consoleErrors', 'pageErrors', 'failedRequests', 'blocked', 'screenshot', 'sha', 'environment', 'startedAt']) {
			assert.ok(key in evidence, `missing key ${key}`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('device: a bad platform exits 2 with usage and writes no evidence', () => {
	// Arrange
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	try {
		// Act
		const run = spawnSync(process.execPath, [SCRIPT, '--platform', 'windows', '--slug', 't', '--root', root], { encoding: 'utf8' });
		// Assert
		assert.equal(run.status, 2);
		assert.match(run.stderr, /Usage/);
		assert.equal(existsSync(join(root, '.harness', 'evidence', 'run-t.json')), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('web evidence names platform web', () => {
	// Arrange: no Playwright in the root, so the web path fails fast but still writes evidence
	const root = mkdtempSync(join(tmpdir(), 'run-the-app-'));
	try {
		// Act
		spawnSync(process.execPath, [SCRIPT, '--url', 'http://localhost:1/', '--slug', 't', '--wait-for', '#ready', '--root', root], { encoding: 'utf8' });
		// Assert
		const evidence = JSON.parse(readFileSync(join(root, '.harness', 'evidence', 'run-t.json'), 'utf8'));
		assert.equal(evidence.platform, 'web');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
