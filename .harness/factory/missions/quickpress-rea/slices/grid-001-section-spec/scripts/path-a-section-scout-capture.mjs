/**
 * E-002 Path A runtime captures — :8888 (QB + GreenShift) and Bricks CDP :9444.
 * Run from quickpress-builder: node ../Orchestrator/.../path-a-section-scout-capture.mjs
 * (or set QUICKPRESS_BUILDER_ROOT).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QB_ROOT =
	process.env.QUICKPRESS_BUILDER_ROOT ||
	path.resolve(process.env.QUICKPRESS_REPO ?? process.env.QUICKPRESS_CHECKOUT ?? '..', 'quickpress-builder');
const playwrightEntry = pathToFileURL(
	path.join(QB_ROOT, 'node_modules/@playwright/test/index.mjs'),
).href;
const { chromium } = await import(playwrightEntry);
const SLICE_DIR = path.join(__dirname, '..');
const SCREENSHOTS = path.join(
	SLICE_DIR,
	'evidence/E-002-section/screenshots',
);
const FACTS_PATH = path.join(SLICE_DIR, 'evidence/E-002-section/capture-facts.json');

const BASE =
	process.env.E2E_BASE_URL?.replace(/\/$/, '') || 'http://localhost:8888';
const USER = process.env.E2E_WP_ADMIN_USER || 'admin';
const PASS = process.env.E2E_WP_ADMIN_PASSWORD || 'test';
const POST_ID = process.env.E2E_QB_POST_ID || '2';
const CDP = process.env.E002_CDP || 'http://127.0.0.1:9444';
const VP = { width: 1280, height: 900 };

fs.mkdirSync(SCREENSHOTS, { recursive: true });

const facts = {
	captured_at: new Date().toISOString(),
	base_url: BASE,
	post_id: POST_ID,
	cdp: CDP,
	files: {},
	notes: [],
};

async function capture(page, fileName, locator) {
	const filePath = path.join(SCREENSHOTS, fileName);
	if (locator) {
		await locator.screenshot({ path: filePath, animations: 'disabled', timeout: 15_000 });
	} else {
		await page.screenshot({
			path: filePath,
			fullPage: false,
			animations: 'disabled',
			timeout: 15_000,
		});
	}
	if (!fs.existsSync(filePath)) {
		throw new Error(`screenshot missing: ${fileName}`);
	}
	facts.files[fileName] = { ok: true, bytes: fs.statSync(filePath).size };
}

async function wpLogin(page) {
	await page.goto(`${BASE}/wp-login.php`, { waitUntil: 'load', timeout: 60_000 });
	const url = page.url();
	if (url.includes('/wp-admin')) {
		return;
	}
	await page.locator('#user_login').fill(USER);
	await page.locator('#user_pass').fill(PASS);
	await page.locator('#wp-submit').click();
	await page.waitForURL(/wp-admin/, { timeout: 60_000 });
}

function editorCanvas(page) {
	return page.frameLocator('iframe[name="editor-canvas"]');
}

async function captureQuickBuilder(page) {
	const qbUrl = `${BASE}/wp-admin/admin.php?page=quick-builder&qb_post=${encodeURIComponent(POST_ID)}`;
	await page.goto(qbUrl, { waitUntil: 'load', timeout: 90_000 });
	await page.locator('#quick-builder-root').waitFor({ timeout: 60_000 });

	const inspector = page.locator('aside[aria-label="Block settings"]');
	const canvas = editorCanvas(page);
	let groups = canvas.locator(
		'.block-editor-block-list__layout.is-root-container > [data-type="core/group"]',
	);
	if ((await groups.count()) === 0) {
		const add = canvas.getByRole('button', { name: 'Add group', exact: true });
		await add.first().click({ timeout: 30_000 });
		groups = canvas.locator(
			'.block-editor-block-list__layout.is-root-container > [data-type="core/group"]',
		);
		await groups.first().waitFor({ timeout: 30_000 });
	}

	const structure = page.getByRole('button', { name: /^structure$/i });
	if ((await structure.count()) > 0 && (await structure.getAttribute('aria-pressed')) !== 'true') {
		await structure.click();
	}
	const tree = page.getByRole('tree', { name: /document structure/i });
	const groupItem = tree.getByRole('treeitem', { name: /^group$/i }).first();
	if ((await groupItem.count()) > 0) {
		await groupItem.click();
	} else {
		await groups.first().click({ force: true });
	}

	await inspector.waitFor({ timeout: 20_000 });

	const advancedTab = inspector.getByRole('tab', { name: 'Advanced', exact: true });
	if ((await advancedTab.count()) > 0) {
		await advancedTab.click();
		const tagSelect = inspector.getByRole('combobox', { name: /html tag/i });
		if ((await tagSelect.count()) > 0) {
			await tagSelect.selectOption('section').catch(async () => {
				const option = inspector.getByRole('option', { name: /^section$/i });
				if ((await option.count()) > 0) {
					await option.click();
				}
			});
		}
	}

	const styleTab = inspector.getByRole('tab', { name: 'Style', exact: true });
	if ((await styleTab.count()) > 0) {
		await styleTab.click();
	}
	for (const tabName of ['Content Layout', 'Style Spacing', 'Spacing']) {
		const tab = inspector.getByRole('tab', { name: tabName, exact: true });
		if ((await tab.count()) > 0) {
			await tab.click();
			break;
		}
	}

	await page.waitForTimeout(500);
	const clipTarget =
		(await page.locator('#quick-builder-root').count()) > 0
			? page.locator('#quick-builder-root')
			: page;
	await capture(page, 'qb-group-section-style-desktop.png', clipTarget);
}

async function captureGreenShift(page) {
	const gsPostId = process.env.E002_GS_POST_ID;
	let editUrl;
	if (gsPostId) {
		editUrl = `${BASE}/wp-admin/post.php?post=${encodeURIComponent(gsPostId)}&action=edit`;
	} else {
		editUrl = `${BASE}/wp-admin/post-new.php?post_type=page`;
	}
	await page.goto(editUrl, { waitUntil: 'load', timeout: 90_000 });
	await page
		.getByRole('button', { name: /close|welcome|got it/i })
		.first()
		.click({ timeout: 5_000 })
		.catch(() => undefined);
	await page
		.locator('body.is-fullscreen-mode')
		.evaluate(() => document.body.classList.remove('is-fullscreen-mode'))
		.catch(() => undefined);
	const settingsToggle = page.getByRole('button', { name: 'Settings', exact: true });
	if ((await settingsToggle.count()) > 0 && (await settingsToggle.getAttribute('aria-pressed')) !== 'true') {
		await settingsToggle.click();
	}

	const canvas = editorCanvas(page);
	let gsBlock = canvas.locator('[data-type="greenshift-blocks/container"]').first();
	if ((await gsBlock.count()) === 0) {
		const defaultBlock = canvas.locator('.block-editor-default-block-appender__content');
		if ((await defaultBlock.count()) > 0) {
			await defaultBlock.click();
		}
		await page.keyboard.type('/box container', { delay: 20 });
		await page.waitForTimeout(800);
		await page.keyboard.press('Enter');
		gsBlock = canvas.locator('[data-type="greenshift-blocks/container"]').first();
	}
	if ((await gsBlock.count()) === 0) {
		const inserter = page.getByRole('button', { name: /^add block$/i }).first();
		if ((await inserter.count()) > 0) {
			await inserter.click();
		}
		const search = page.getByPlaceholder(/search/i).first();
		if ((await search.count()) > 0) {
			await search.fill('box container');
			await page.waitForTimeout(600);
			const option = page.getByRole('option', { name: /container/i }).first();
			if ((await option.count()) > 0) {
				await option.click();
			} else {
				await page.keyboard.press('Enter');
			}
		}
		gsBlock = canvas.locator('[data-type="greenshift-blocks/container"]').first();
	}
	await gsBlock.waitFor({ timeout: 45_000 });
	await gsBlock.click();

	if ((await settingsToggle.count()) > 0 && (await settingsToggle.getAttribute('aria-pressed')) !== 'true') {
		await settingsToggle.click();
	}
	const layoutGroup = page
		.locator('.interface-complementary-area, .edit-post-sidebar')
		.getByRole('button', { name: /layout|dimensions|spacing/i })
		.first();
	if ((await layoutGroup.count()) > 0) {
		await layoutGroup.click().catch(() => undefined);
		await page.waitForTimeout(400);
	}
	const recover = page.getByRole('button', { name: /attempt recovery/i });
	if ((await recover.count()) > 0) {
		await recover.click().catch(() => undefined);
		await page.waitForTimeout(800);
	}
	const settings = page.locator('.interface-complementary-area').first();
	await settings.waitFor({ state: 'visible', timeout: 20_000 });
	await page.waitForTimeout(600);
	await capture(page, 'greenshift-container-section-desktop.png', settings);
}

async function captureBricks(browser, authCookies) {
	const context = browser.contexts()[0];
	if (!context) {
		throw new Error('no CDP context on :9444');
	}
	if (authCookies?.length) {
		await context.addCookies(authCookies);
	}
	const page = await context.newPage();
	page.on('dialog', async (d) => d.dismiss().catch(() => undefined));
	await page.setViewportSize(VP);
	try {
		if (!authCookies?.length) {
			await wpLogin(page);
		}
		const builderUrl = `${BASE}/?page_id=${POST_ID}&bricks=run`;
		await page.goto(builderUrl, { waitUntil: 'load', timeout: 90_000 });
		await page.locator('#bricks-toolbar-top').waitFor({ timeout: 60_000 });

		const builderFrame = page.frameLocator('#bricks-builder-iframe');
		const previewSection = builderFrame.locator('.brxe-section').first();
		if ((await previewSection.count()) > 0) {
			await previewSection.click({ timeout: 20_000 });
		} else {
			facts.notes.push('bricks: no preview section — insert Section tile');
			await page
				.locator('#bricks-panel-elements')
				.getByText(/^Section$/i)
				.first()
				.click({ timeout: 20_000 })
				.catch(() => undefined);
		}
		await page.waitForTimeout(800);

	const styleTab = page
		.locator('#bricks-panel-element, #bricks-panel-header')
		.getByText(/^Style$/i)
		.first();
	await styleTab.click({ timeout: 8_000 }).catch(() => undefined);
	const layoutQuick = page
		.locator('#bricks-panel-element')
		.getByText(/^Layout$/i)
		.first();
	if ((await layoutQuick.count()) > 0) {
		await layoutQuick.click({ timeout: 5_000 }).catch(() => undefined);
	}
	await page.waitForTimeout(400);

	await page.evaluate(() => {
		const panel = document.querySelector('#bricks-panel-element');
		if (panel) {
			panel.style.setProperty('display', 'block', 'important');
			panel.style.setProperty('visibility', 'visible', 'important');
			panel.style.setProperty('opacity', '1', 'important');
		}
		const titles =
			panel?.querySelectorAll('.control-group-title, .group-title, h3, .title') ??
			[];
		for (const node of titles) {
			if (/layout/i.test(node.textContent || '')) {
				node.scrollIntoView({ block: 'nearest' });
				break;
			}
		}
	});

	const panel = page.locator('#bricks-panel-element');
	const filePath = path.join(SCREENSHOTS, 'bricks-section-layout-desktop.png');
	try {
		await capture(page, 'bricks-section-layout-desktop.png', panel);
	} catch {
		const cdp = await page.context().newCDPSession(page);
		const box = await panel.boundingBox().catch(() => null);
		if (box) {
			const shot = await cdp.send('Page.captureScreenshot', {
				format: 'png',
				clip: {
					x: box.x,
					y: box.y,
					width: box.width,
					height: box.height,
					scale: 1,
				},
			});
			fs.writeFileSync(filePath, Buffer.from(shot.data, 'base64'));
			facts.files['bricks-section-layout-desktop.png'] = {
				ok: true,
				bytes: fs.statSync(filePath).size,
				via: 'cdp_clip',
			};
		} else {
			await page.screenshot({ path: filePath, fullPage: false });
			facts.files['bricks-section-layout-desktop.png'] = {
				ok: true,
				bytes: fs.statSync(filePath).size,
				via: 'full_viewport_fallback',
			};
		}
	}
	} finally {
		await page.close().catch(() => undefined);
	}
}

async function main() {
	const browser8888 = await chromium.launch({ headless: true });
	const ctx = await browser8888.newContext({ viewport: VP });
	const page = await ctx.newPage();

	const errors = [];
	let authCookies = [];
	try {
		await wpLogin(page);
		authCookies = await ctx.cookies();
		try {
			await captureQuickBuilder(page);
		} catch (error) {
			errors.push(error);
			facts.notes.push(`qb capture: ${error.message}`);
		}
		try {
			await captureGreenShift(page);
		} catch (error) {
			errors.push(error);
			facts.notes.push(`greenshift capture: ${error.message}`);
		}
	} finally {
		await browser8888.close();
	}

	let bricksBrowser;
	try {
		bricksBrowser = await chromium.connectOverCDP(CDP);
		await captureBricks(bricksBrowser, authCookies);
	} catch (error) {
		errors.push(error);
		facts.notes.push(`bricks CDP capture error: ${error.message}`);
	} finally {
		if (bricksBrowser) {
			await bricksBrowser.close().catch(() => undefined);
		}
	}

	const required = [
		'qb-group-section-style-desktop.png',
		'greenshift-container-section-desktop.png',
		'bricks-section-layout-desktop.png',
	];
	const missing = required.filter((name) => !facts.files[name]?.ok);
	if (missing.length > 0 || errors.length > 0) {
		throw new AggregateError(
			errors.length > 0 ? errors : [new Error(`missing screenshots: ${missing.join(', ')}`)],
			'one or more captures failed',
		);
	}

	fs.writeFileSync(FACTS_PATH, `${JSON.stringify(facts, null, 2)}\n`);
	console.log(JSON.stringify({ ok: true, screenshots: Object.keys(facts.files) }));
}

main().catch((error) => {
	facts.notes.push(String(error?.stack || error));
	fs.writeFileSync(FACTS_PATH, `${JSON.stringify(facts, null, 2)}\n`);
	console.error(error);
	process.exit(1);
});