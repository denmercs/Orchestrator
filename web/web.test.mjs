import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { securityHeaders } from "../server/console-security.ts";

const dir = new URL("./", import.meta.url);
const read = (path) => readFileSync(new URL(path, dir), "utf8");
const html = () => read("index.html");

// Every page file we wrote (the vendored library is checked separately).
const ownFiles = () => [
  ...readdirSync(dir).filter((f) => /\.(html|js|css|svg)$/.test(f) && !f.endsWith(".test.mjs")),
  ...readdirSync(new URL("sections/", dir)).filter((f) => f.endsWith(".js")).map((f) => `sections/${f}`),
];

test("index.html loads exactly one module script, app.js, and one stylesheet", () => {
  const scripts = [...html().matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /type="module"/);
  assert.match(scripts[0][1], /src="web\/app\.js"/);
  // No inline body: the CSP allows no inline script.
  assert.equal(scripts[0][2].trim(), "");
  const sheets = [...html().matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)];
  assert.equal(sheets.length, 1);
  assert.match(sheets[0][0], /href="web\/style\.css"/);
});

test("index.html has no inline style, style block or inline event handler", () => {
  assert.doesNotMatch(html(), /<style\b/i);
  assert.doesNotMatch(html(), /\sstyle\s*=/i);
  assert.doesNotMatch(html(), /\son[a-z]+\s*=/i);
});

test("no page file asks for an http(s) address", () => {
  assert.ok(ownFiles().includes("app.js"), "app.js is scanned");
  for (const file of ownFiles()) {
    // Comments may name a URL, and an SVG xmlns is a name, not a request; code may not.
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/xmlns="[^"]*"/g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /https?:\/\//i, file);
  }
});

test("app.js opens external links with rel noreferrer noopener", () => {
  const js = read("app.js");
  assert.match(js, /noreferrer noopener/);
  // Every target=_blank is paired with the rel.
  assert.equal((js.match(/_blank/g) ?? []).length, (js.match(/noreferrer noopener/g) ?? []).length);
});

test("the security policy allows these files: same-origin script and style only", () => {
  const csp = securityHeaders()["Content-Security-Policy"];
  const directive = (name) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `));
  assert.equal(directive("script-src"), "script-src 'self'");
  assert.equal(directive("style-src"), "style-src 'self'");
  // The page's own imports are relative, so 'self' covers them.
  assert.match(read("app.js"), /from "\.\/vendor\/htm-preact-standalone\.module\.js"/);
  assert.doesNotMatch(read("app.js"), /\beval\(|new Function\(/);
});

test("the page shell names the Control Room parts", () => {
  const js = read("app.js");
  assert.match(js, /Not connected — open from Paseo/);
  assert.match(js, /api\/board/);
  assert.match(js, /EventSource\(`\$\{BASE\}api\/events`\)/);
  assert.match(js, /\(\$\{[^}]+\}\) Orchestrator/);
  assert.match(read("style.css"), /#0f1115/);
  assert.match(html(), /favicon\.svg/);
});
