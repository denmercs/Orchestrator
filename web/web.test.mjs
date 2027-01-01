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

// Render-only check without a DOM: expand components and gather the words a person would read.
const words = (node) => {
  if (node === null || node === undefined || node === false || node === true) return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(words);
  if (typeof node.type === "function") return words(node.type(node.props));
  return [
    ...(node.props["aria-label"] ? [`[${node.props["aria-label"]}]`] : []),
    ...words(node.props.children),
  ];
};

const RUN = {
  sha: "abc1234def", trigger: "pr-head", at: "2026-12-01T12:00:00.000Z", ok: false, reason: null,
  commands: [{ cmd: "npm test", exit: 1, ms: 4200, tail: "1 failing: renders tabs" }, { cmd: "npm run typecheck", exit: 0, ms: 900, tail: "" }],
  outOfScope: ["docs/stray.md"], flaky: ["tabs.flaky"], groups: [{ cause: "Missing tab prop", tests: ["tabs a", "tabs b"] }], coverage: "coverage?story=S3",
};

test("the Verify section lists runs newest first with commands, the failing tail, flaky tests, root causes, stray files and a coverage link", async () => {
  const { VerifySection } = await import(new URL("sections/verify.js", dir));
  const older = { ...RUN, sha: "1111111aaa", ok: true, commands: [{ cmd: "npm test", exit: 0, ms: 1500, tail: "" }], outOfScope: [], flaky: [], groups: [], coverage: null };

  const text = words(VerifySection({ runs: [RUN, older] })).join(" ");

  // Newest first, with the short SHA and trigger.
  assert.ok(text.indexOf("abc1234") < text.indexOf("1111111"), "newest run comes first");
  assert.match(text, /pr-head/);
  // Each command with exit code and duration; the failing tail.
  assert.match(text, /npm test/);
  assert.match(text, /exit 1/);
  assert.match(text, /4\.2 s/);
  assert.match(text, /1 failing: renders tabs/);
  // testorch extras and the stray file.
  assert.match(text, /tabs\.flaky/);
  assert.match(text, /Missing tab prop/);
  assert.match(text, /docs\/stray\.md/);
  assert.match(text, /Coverage/);
  // No cost or money anywhere.
  assert.doesNotMatch(text, /\$|cost/i);
});

test("the Verify section hides flaky, root-cause and coverage rows when the run recorded none, and says so when there are no runs", async () => {
  const { VerifySection } = await import(new URL("sections/verify.js", dir));
  const plain = { ...RUN, outOfScope: [], flaky: [], groups: [], coverage: null };

  const text = words(VerifySection({ runs: [plain] })).join(" ");
  const none = words(VerifySection({ runs: [] })).join(" ");

  assert.match(text, /npm test/);
  assert.doesNotMatch(text, /Flaky|Root cause|Coverage|Outside the plan/);
  assert.match(none, /No Verify runs yet/);
});

test("the Landed section shows each metric's target beside its actual above the list, as %, USD and minutes, with no-target-yet and breaches marked", async () => {
  const { Landed } = await import(new URL("sections/landed.js", dir));
  const targets = {
    cost: { target: 1.5, actual: 2.25, breach: null },
    cycleMinutes: { target: 12, actual: 30, breach: { since: "S3", stories: ["S3", "S4", "S5"], actuals: [30, 31, 32] } },
    errorRate: { target: null, actual: 0.1, breach: null },
    stuckRate: { target: 0.05, actual: 0, breach: null },
    completion: { target: 0.9, actual: 1, breach: null },
  };

  const text = words(Landed({ rows: [], base: "/t/", onCopy: () => {}, targets })).join(" ");

  assert.match(text, /Cost per story\s+\$1\.50\s+\$2\.25/);
  assert.match(text, /Step cycle time\s+12 min\s+30 min/);
  assert.match(text, /Step error rate\s+no target yet\s+10%/);
  assert.match(text, /Stuck rate\s+5%\s+0%/);
  assert.match(text, /Completion rate\s+90%\s+finished alone/);
  // Only the breached metric is marked, and the strip comes before the list.
  assert.equal((text.match(/off target/g) ?? []).length, 1);
  assert.match(text, /Step cycle time\s+12 min\s+30 min\s+off target/);
  assert.ok(text.indexOf("Cost per story") < text.indexOf("Nothing landed yet"));
  // No targets read yet: no strip.
  assert.doesNotMatch(words(Landed({ rows: [], base: "/t/", onCopy: () => {}, targets: null })).join(" "), /Cost per story/);
});

test("Landed labels the latest completion per story, not as a rate", async () => {
  const { Landed } = await import(new URL("sections/landed.js", dir));
  const metric = (target, actual) => ({ target, actual, breach: null });
  const targets = { cost: metric(1, 1), cycleMinutes: metric(1, 1), errorRate: metric(0, 0), stuckRate: metric(0, 0), completion: metric(0.8, 0) };

  const text = words(Landed({ rows: [], base: "/t/", onCopy: () => {}, targets })).join(" ");

  assert.match(text, /Completion rate\s+80%\s+needed you/);
});

test("the Decisions section lists each decision with who and why, and shows the record path only when there is one", async () => {
  const { DecisionsSection } = await import(new URL("sections/story.js", dir));
  const decisions = [
    { at: "2026-12-01T10:00:00.000Z", kind: "plan", by: "you", text: "You approved the plan", why: "looks right" },
    { at: "2026-12-03T10:00:00.000Z", kind: "merge", by: "policy", text: "S1 merged (PR #7)", why: "" },
  ];

  const withRecord = words(DecisionsSection({ decisions, recordPath: "/home/me/.orchestrator/stories/repo/init/S1" })).join(" ");
  const none = words(DecisionsSection({ decisions: [], recordPath: null })).join(" ");

  // In order, each with its kind, who, text and why; the path is shown.
  assert.ok(withRecord.indexOf("You approved the plan") < withRecord.indexOf("S1 merged"), "oldest first");
  assert.match(withRecord, /plan/);
  assert.match(withRecord, /policy/);
  assert.match(withRecord, /looks right/);
  assert.match(withRecord, /\.orchestrator\/stories\/repo\/init\/S1/);
  // No decisions and no record: it says so, and shows no path.
  assert.match(none, /No decisions recorded yet/);
  assert.doesNotMatch(none, /Record:/);
});

test("the Attention section lists each item's reason with a link under the page's token, and says so when there is nothing", async () => {
  const { AttentionSection } = await import(new URL("sections/story.js", dir));
  const story = { repo: "/r", initiative: "init", id: "S1", title: "Thing" };
  const attention = [
    { story, kind: "blocked", reason: "blocked: the same tests keep failing", link: "/story/S1?repo=%2Fr&initiative=init", at: "2026-12-05T00:00:00.000Z" },
    { story, kind: "untested", reason: "3 changed lines have no test", link: "/coverage?repo=%2Fr&initiative=init&story=S1", at: "2026-12-04T00:00:00.000Z" },
  ];
  // The hrefs of every link in the rendered tree.
  const hrefs = (node) => (node === null || node === undefined || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(hrefs) : typeof node.type === "function" ? hrefs(node.type(node.props)) : [...(node.props.href ? [node.props.href] : []), ...hrefs(node.props.children)]);

  const listed = AttentionSection({ attention, base: "/t/abc/" });
  const none = words(AttentionSection({ attention: [], base: "/t/abc/" })).join(" ");

  // In order, each with its reason; links carry the token prefix.
  const text = words(listed).join(" ");
  assert.ok(text.indexOf("the same tests keep failing") < text.indexOf("3 changed lines have no test"), "in the order given");
  assert.deepEqual(hrefs(listed), ["/t/abc/story/S1?repo=%2Fr&initiative=init", "/t/abc/coverage?repo=%2Fr&initiative=init&story=S1"]);
  assert.match(none, /Nothing to look at\./);
});

test("the Story trail's duration text rounds to seconds, minutes, then hours, and shows nothing for an unknown time", async () => {
  const { duration } = await import(new URL("sections/story.js", dir));

  // Examples, including the rounding edges at 60 s and 60 min.
  assert.equal(duration(0), "0s");
  assert.equal(duration(45_000), "45s");
  assert.equal(duration(59_400), "59s");
  assert.equal(duration(59_600), "1m");
  assert.equal(duration(14 * 60_000), "14m");
  assert.equal(duration(59.6 * 60_000), "1h 00m");
  assert.equal(duration(65 * 60_000), "1h 05m");
  assert.equal(duration(25 * 3_600_000), "25h 00m");
  // Unknown is blank, never 0s.
  for (const unknown of [null, undefined, NaN, Infinity, -1, "5"]) assert.equal(duration(unknown), "");

  // Property: any non-negative time gives s, m or h-m text, and a longer time never reads as a shorter one.
  const seconds = (text) => {
    const [, h, m] = /^(?:(\d+)h )?(\d+)[ms]?$/.exec(text.replace(/s$/, "")) ?? [];
    return text.endsWith("s") ? Number(m) : text.endsWith("m") && !text.includes("h") ? Number(m) * 60 : Number(h) * 3600 + Number(m) * 60;
  };
  let last = -1;
  for (let ms = 0; ms < 4 * 3_600_000; ms += 7_919) {
    const text = duration(ms);
    assert.match(text, /^(\d+s|\d+m|\d+h \d\dm)$/);
    const value = seconds(text);
    assert.ok(value >= last, `${ms}ms gave ${text}`);
    last = value;
  }
});

test("the Story trail lists a node's slowest tool calls with their times, and shows nothing when there are none", async () => {
  const { SlowTools } = await import(new URL("sections/story.js", dir));
  const slowTools = [{ name: "Bash", ms: 130_000 }, { name: "Read", ms: 45_000 }];

  const listed = words(SlowTools({ slowTools })).join(" ");

  // Longest first, as the server sent them, each with its name and rounded time.
  assert.match(listed, /slowest:\s+Bash 2m, Read 45s/);
  // Unknown or absent is blank, never an empty "slowest:" line.
  for (const none of [null, undefined, []]) assert.equal(words(SlowTools({ slowTools: none })).join("").trim(), "");
});

test("the Story trail says a seat's tool times are not available, naming the provider, unless real timings exist", async () => {
  const { SlowTools } = await import(new URL("sections/story.js", dir));

  const marked = words(SlowTools({ slowTools: null, slowToolsUnavailable: ["gemini"] })).join(" ");
  const mixed = words(SlowTools({ slowTools: [{ name: "Bash", ms: 45_000 }], slowToolsUnavailable: ["gemini"] })).join(" ");

  assert.match(marked, /slowest:\s+not available \(gemini\)/);
  // Real timings win over the marker.
  assert.match(mixed, /slowest:\s+Bash 45s/);
  assert.doesNotMatch(mixed, /not available/);
});
