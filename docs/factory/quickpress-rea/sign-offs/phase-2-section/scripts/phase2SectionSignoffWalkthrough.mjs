/**
 * Phase 2 Section parity sign-off walkthrough (Quick Builder / Den delegation).
 * Desktop witness deck from E-002 pack + scroll through section-phase-2-control-checklist.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIGNOFF_ROOT = path.resolve(
	process.env.PHASE2_SIGNOFF_DIR ||
		'C:/Users/denme/Desktop/Projects/Orchestrator/.harness/factory/missions/quickpress-rea/sign-offs/phase-2-section',
);
const PACK_DIR =
	process.env.E002_EVIDENCE_DIR ||
	'C:/Users/denme/Desktop/Projects/Orchestrator/.harness/factory/missions/quickpress-rea/slices/grid-001-section-spec/evidence/E-002-section';
const CHECKLIST_MD = path.join(SIGNOFF_ROOT, 'section-phase-2-control-checklist.md');
const WITNESS_FRAME = path.join(SIGNOFF_ROOT, 'witness-frame.html');
const CHECKLIST_HTML = path.join(SIGNOFF_ROOT, '_checklist-walkthrough.html');
const VIDEO_SCRATCH = path.join(SIGNOFF_ROOT, '_walkthrough-video-scratch');
const OUT_WEBM = path.join(SIGNOFF_ROOT, 'phase-2-section-signoff.webm');

const WITNESS_PNGS = [
	'bricks-section-layout-desktop.png',
	'greenshift-container-section-desktop.png',
	'qb-group-section-style-desktop.png',
].map((name) => ({ name, abs: path.join(PACK_DIR, 'screenshots', name) }));

function fileUrl(abs) {
	return `file:///${abs.replace(/\\/g, '/').replace(/^\/+/, '')}`;
}

function buildChecklistHtml() {
	const md = fs.readFileSync(CHECKLIST_MD, 'utf8');
	const escaped = md
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
	const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/>
<title>Phase 2 Section checklist</title>
<style>
body{font-family:system-ui,sans-serif;max-width:1100px;margin:0 auto;padding:2rem 1.5rem 4rem;background:#0d1117;color:#e6edf3;line-height:1.5;font-size:15px}
pre{white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:13px}
</style></head><body><pre>${escaped}</pre></body></html>`;
	fs.writeFileSync(CHECKLIST_HTML, html, 'utf8');
}

async function waitImagePainted(page) {
	await page.waitForFunction(() => {
		const img = document.querySelector('img#shot');
		return img && img.complete && img.naturalWidth > 0;
	});
}

async function showWitness(page, { name, abs }, holdMs) {
	const q = new URLSearchParams({ src: fileUrl(abs), label: name });
	await page.goto(`${fileUrl(WITNESS_FRAME)}?${q.toString()}`);
	await page.waitForLoadState('load');
	await waitImagePainted(page);
	await page.waitForTimeout(holdMs);
}

async function scrollChecklist(page) {
	await page.goto(fileUrl(CHECKLIST_HTML));
	await page.waitForLoadState('load');
	await page.waitForTimeout(800);
	const steps = 16;
	const maxScroll = await page.evaluate(() => document.body.scrollHeight - window.innerHeight);
	for (let i = 0; i <= steps; i++) {
		const y = Math.round((maxScroll * i) / steps);
		await page.evaluate((yy) => window.scrollTo(0, yy), y);
		await page.waitForTimeout(500);
	}
}

async function main() {
	for (const w of WITNESS_PNGS) {
		if (!fs.existsSync(w.abs)) {
			console.error(`Missing witness PNG: ${w.abs}`);
			process.exit(1);
		}
	}
	buildChecklistHtml();
	fs.mkdirSync(VIDEO_SCRATCH, { recursive: true });
	fs.mkdirSync(path.dirname(OUT_WEBM), { recursive: true });

	const browser = await chromium.launch({ headless: true });
	const context = await browser.newContext({
		recordVideo: { dir: VIDEO_SCRATCH, size: { width: 1280, height: 720 } },
		viewport: { width: 1280, height: 720 },
	});
	const page = await context.newPage();

	for (const w of WITNESS_PNGS) {
		await showWitness(page, w, 2200);
	}
	await scrollChecklist(page);
	await page.waitForTimeout(1200);

	const video = page.video();
	await context.close();
	await browser.close();

	if (!video) {
		console.error('No Playwright video handle');
		process.exit(1);
	}
	const recorded = await video.path();
	fs.copyFileSync(recorded, OUT_WEBM);
	console.log(`Wrote ${OUT_WEBM}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});