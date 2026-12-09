#!/usr/bin/env node
/**
 * Open the running app and capture runtime evidence.
 *
 * Usage:
 *   node .claude/skills/run-the-app/scripts/run-the-app.mjs --url <url> --slug <kebab> [--root .]
 *     [--wait-for <css>] [--journey <file>] [--timeout <ms>] [--allow-host <host>]...
 *   node .claude/skills/run-the-app/scripts/run-the-app.mjs --help
 * (fallback: ~/.claude/skills/run-the-app/scripts/run-the-app.mjs)
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runOnDevice } from './run-on-device.mjs';

export const USAGE = `Usage: run-the-app.mjs --url <url> --slug <kebab> [--root .] [--wait-for <css>]
  [--journey <file>] [--timeout <ms, default 30000>] [--allow-host <host>]...
       run-the-app.mjs --platform android|ios --slug <kebab> [--root .] [--begin]`;

/**
 * @param {string[]} argv
 * @returns {{ help: boolean, url?: string, slug?: string, root: string, waitFor?: string,
 *   journey?: string, timeout: number, allowHosts: string[] }}
 */
export function parseArgs(argv) {
	const opts = { help: false, root: '.', timeout: 30000, allowHosts: [], begin: false };
	for (let i = 0; i < argv.length; i++) {
		let arg = argv[i];
		let value;
		const eq = arg.indexOf('=');
		if (arg.startsWith('--') && eq !== -1) {
			value = arg.slice(eq + 1);
			arg = arg.slice(0, eq);
		}
		const take = () => {
			if (value !== undefined) return value;
			const next = argv[i + 1];
			if (next === undefined || next.startsWith('--')) return undefined;
			i++;
			return next;
		};
		switch (arg) {
			case '--help': case '-h': opts.help = true; break;
			case '--url': opts.url = take(); break;
			case '--slug': opts.slug = take(); break;
			case '--root': opts.root = take() ?? '.'; break;
			case '--wait-for': opts.waitFor = take(); break;
			case '--journey': opts.journey = take(); break;
			case '--timeout': opts.timeout = Number(take()) || 30000; break;
			case '--platform': opts.platform = take(); break;
			case '--begin': opts.begin = true; break;
			case '--allow-host': { const host = take(); if (host) opts.allowHosts.push(host); break; }
			default: break;
		}
	}
	return opts;
}

/**
 * True only when no tooling step failed and no product error was seen.
 * Entries in blocked (requests the script aborted itself) never count.
 * @param {{ consoleErrors: unknown[], pageErrors: unknown[], failedRequests: unknown[], blocked?: unknown[], reason?: string | null }} evidence
 */
export function verdict(evidence) {
	if (typeof evidence.reason === 'string' && evidence.reason !== '') return false;
	return evidence.consoleErrors.length === 0 && evidence.pageErrors.length === 0 && evidence.failedRequests.length === 0;
}

const PLAYWRIGHT_PACKAGES = ['playwright', 'playwright-core', '@playwright/test'];

/** Load chromium from the app repo's own node_modules, never from the kit. */
function loadChromium(root) {
	const require = createRequire(join(root, 'package.json'));
	for (const name of PLAYWRIGHT_PACKAGES) {
		try {
			const chromium = require(name).chromium;
			if (chromium) return chromium;
		} catch {
			// try the next package
		}
	}
	return null;
}

function headSha(root) {
	const run = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
	return run.status === 0 ? run.stdout.trim() : null;
}

/**
 * Git tree hash of the worktree outside .harness/, which equals HEAD^{tree} once the work is committed.
 * Uses a temp index so the real index is untouched. Null when git cannot say.
 */
function worktreeTree(root) {
	const dir = mkdtempSync(join(tmpdir(), 'run-the-app-index-'));
	try {
		const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
		const git = (...args) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
		// Seed from HEAD so tracked files that .gitignore matches (force-added dist/, vendored code) stay, as in commitStory.
		// With no commit yet there is no HEAD to seed from; add -A alone then matches a first commit.
		git('read-tree', 'HEAD');
		// Like commitStory: stage all, then unstage .harness. An exclude pathspec makes add exit 1 when .harness is ignored.
		if (git('add', '-A').status !== 0) return null;
		git('reset', '-q', '--', '.harness');
		const tree = git('write-tree');
		return tree.status === 0 ? tree.stdout.trim() : null;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Write the evidence file (always), setting ok from the verdict. Returns the evidence. */
function writeEvidence(root, slug, evidence) {
	evidence.ok = verdict(evidence);
	const dir = join(root, '.harness', 'evidence');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `run-${slug}.json`), JSON.stringify(evidence, null, 2) + '\n');
	return evidence;
}

/**
 * Abort every request and WebSocket to a host outside allowHosts, recording each aborted request in
 * evidence.blocked. Same rule as the repo's playwright-block helper (copied, not imported).
 */
async function blockOutsideHosts(context, allowHosts, evidence, blockedRequests) {
	await context.route('**/*', (route) => {
		const request = route.request();
		const { hostname } = new URL(request.url());
		if (allowHosts.has(hostname)) return route.fallback();
		blockedRequests.add(request);
		evidence.blocked.push({ url: request.url() });
		return route.abort();
	});
	// context.route does not see WebSockets. routeWebSocket exists from Playwright 1.48.
	if (typeof context.routeWebSocket === 'function') {
		await context.routeWebSocket('**/*', (ws) => (allowHosts.has(new URL(ws.url()).hostname) ? ws.connectToServer() : ws.close()));
	}
}

/** Screenshot and environment, written into evidence. Throws on failure; callers decide what that means. */
async function snapshot(page, browser, root, slug, evidence) {
	const shot = join(root, '.harness', 'evidence', `run-${slug}.png`);
	mkdirSync(join(root, '.harness', 'evidence'), { recursive: true });
	await page.screenshot({ path: shot });
	evidence.screenshot = relative(root, shot).replaceAll('\\', '/');
	const seen = await page.evaluate(() => ({
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		locale: navigator.language,
		viewport: { width: window.innerWidth, height: window.innerHeight },
	}));
	evidence.environment = { ...seen, browser: browser.version() };
}

/** Run the journey module, failing when it does not finish within the time limit. */
async function runJourney(page, opts, root) {
	const journey = await import(pathToFileURL(resolve(root, opts.journey)).href);
	let timer;
	const limit = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`journey did not finish within ${opts.timeout} ms`)), opts.timeout);
	});
	try {
		await Promise.race([journey.default(page, { url: opts.url }), limit]);
	} finally {
		clearTimeout(timer);
	}
}

/** Open the page in headless Chromium and fill evidence from what the page does. */
async function capture(chromium, opts, root, evidence) {
	let browser;
	let page;
	try {
		evidence.step = 'launch';
		browser = await chromium.launch();
		const context = await browser.newContext();
		const allowHosts = new Set(['localhost', '127.0.0.1', '[::1]', new URL(opts.url).hostname, ...opts.allowHosts]);
		const blockedRequests = new Set();
		await blockOutsideHosts(context, allowHosts, evidence, blockedRequests);
		page = await context.newPage();
		page.setDefaultTimeout(opts.timeout);
		page.on('console', (message) => {
			if (message.type() !== 'error') return;
			// Chromium logs "Failed to load resource" for a request we aborted ourselves; that is blocked, not a product error.
			const failedUrl = message.location().url;
			if (failedUrl && evidence.blocked.some((entry) => entry.url === failedUrl)) return;
			evidence.consoleErrors.push(message.text());
		});
		page.on('pageerror', (error) => evidence.pageErrors.push(error.message));
		page.on('response', (response) => {
			if (response.status() >= 400) evidence.failedRequests.push({ url: response.url(), status: response.status() });
		});
		page.on('requestfailed', (request) => {
			if (blockedRequests.has(request)) return;
			evidence.failedRequests.push({ url: request.url(), error: request.failure()?.errorText ?? 'failed' });
		});
		evidence.step = 'open';
		await page.goto(opts.url);
		if (opts.waitFor) {
			evidence.step = 'wait';
			await page.waitForSelector(opts.waitFor);
		}
		if (opts.journey) {
			evidence.step = 'journey';
			await runJourney(page, opts, root);
		}
		evidence.step = 'screenshot';
		await snapshot(page, browser, root, opts.slug, evidence);
		evidence.step = null;
	} catch (error) {
		const first = error instanceof Error ? error.message.split('\n')[0] : String(error);
		evidence.reason = evidence.step === 'wait' ? `wait: ${first} (selector ${opts.waitFor})` : `${evidence.step}: ${first}`;
		// A failure is evidence too: keep what the page looked like, best effort.
		if (page && !evidence.screenshot) await snapshot(page, browser, root, opts.slug, evidence).catch(() => {});
	} finally {
		await browser?.close();
	}
}

export async function main(argv, device = {}) {
	const opts = parseArgs(argv);
	if (opts.help) {
		console.log(USAGE);
		return 0;
	}
	if (opts.platform !== undefined && opts.platform !== 'android' && opts.platform !== 'ios') {
		console.error(USAGE);
		return 2;
	}
	if ((!opts.url && !opts.platform) || !opts.slug) {
		console.error(USAGE);
		return 2;
	}
	if (!/^[a-z0-9-]+$/.test(opts.slug)) {
		console.error(`run-the-app: --slug must match [a-z0-9-]+, got ${opts.slug}`);
		return 2;
	}
	if (opts.platform) {
		const root = resolve(opts.root);
		const evidence = newEvidence(opts, root);
		await runOnDevice(opts, root, evidence, device.probe, device.runner);
		if (opts.begin && !evidence.reason) return 0;
		return finish(root, opts.slug, evidence);
	}
	if (!/^https?:\/\/[^/]/i.test(opts.url) || !URL.canParse(opts.url)) {
		console.error(`run-the-app: --url must be an http(s) URL, got ${opts.url}`);
		return 2;
	}
	if (!opts.waitFor && !opts.journey) {
		console.error('run-the-app: give --wait-for <css> or --journey <file>: evidence is collected only after a named condition');
		return 2;
	}
	const root = resolve(opts.root);
	const evidence = newEvidence(opts, root);
	const chromium = loadChromium(root);
	if (!chromium) {
		evidence.step = 'launch';
		evidence.reason = `launch: Playwright not found in ${root} (install playwright or playwright-core in the app repo)`;
	} else {
		await capture(chromium, opts, root, evidence);
	}
	return finish(root, opts.slug, evidence);
}

function newEvidence(opts, root) {
	return {
		ok: false,
		reason: null,
		step: null,
		platform: opts.platform ?? 'web',
		url: opts.url ?? null,
		journey: opts.journey ?? null,
		waitFor: opts.waitFor ?? null,
		consoleErrors: [],
		pageErrors: [],
		failedRequests: [],
		blocked: [],
		screenshot: null,
		sha: headSha(root),
		tree: worktreeTree(root),
		environment: null,
		startedAt: new Date().toISOString(),
	};
}

function finish(root, slug, evidence) {
	writeEvidence(root, slug, evidence);
	if (evidence.reason) console.error(`run-the-app: ${evidence.reason}`);
	return evidence.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await main(process.argv.slice(2));
}
