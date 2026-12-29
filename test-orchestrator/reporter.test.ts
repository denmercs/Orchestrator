import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDetails, buildSummary, coverageText } from "./reporter.ts";
import type { TestResult } from "./types.ts";

const failed = (name: string, message: string, line = 1): TestResult => ({
  file: "cart.spec.js",
  line,
  name,
  status: "failed",
  durationMs: 1,
  message,
});
const results = (): TestResult[] => [
  failed("cart a", "AssertionError: expected 1 to be 2 // Object.is equality"),
  failed("cart b", "AssertionError: expected 3 to be 4"),
  { file: "cart.spec.js", line: 9, name: "cart ok", status: "passed", durationMs: 1 },
];

test("failure ids are stable for the same results and change only for the failure whose first message line changed", () => {
  // Act: two runs over equal results, then one with a different assertion in the first failure.
  const one = buildSummary(results());
  const two = buildSummary(results());
  const edited = results();
  edited[0].message = "AssertionError: expected 1 to be 3";
  const changed = buildSummary(edited);

  // Assert: equal, well-formed ids across runs.
  assert.deepEqual(one.failures.map((f) => f.id), two.failures.map((f) => f.id));
  for (const { id } of one.failures) assert.match(id, /^f[0-9a-f]{8}$/);
  assert.notEqual(one.failures[0].id, one.failures[1].id);
  // Assert: only the edited failure gets a new id.
  assert.notEqual(changed.failures[0].id, one.failures[0].id);
  assert.equal(changed.failures[1].id, one.failures[1].id);
});

test("two failures with the same file, name and message line get a -2 suffix on the second", () => {
  // Act
  const summary = buildSummary([failed("cart a", "boom"), failed("cart a", "boom"), failed("cart a", "boom")]);
  const [first, second, third] = summary.failures.map((f) => f.id);

  // Assert: the ids stay distinct so explain can tell them apart.
  assert.match(first, /^f[0-9a-f]{8}$/);
  assert.equal(second, `${first}-2`);
  assert.equal(third, `${first}-3`);
});

const long = (label: string) => `${label}-${"x".repeat(120)}`;
const wide = (): TestResult[] =>
  ["a", "b", "c"].map((name) => failed(`cart ${name}`, `AssertionError: expected ${long("got")}${name} to deeply equal ${long("want")}${name}`));
const failLines = (text: string) => text.split("\n").filter((line) => line.startsWith("FAIL  "));

test("without a token budget the text is the same as before", () => {
  // Act
  const plain = buildSummary(wide());
  const huge = buildSummary(wide(), undefined, undefined, { tokenBudget: 100000 });

  // Assert: a budget that already fits changes nothing, and long values are shown in full.
  assert.equal(huge.text, plain.text);
  assert.ok(plain.text.includes(long("want")));
  assert.ok(!plain.text.includes("Over budget"));
});

test("a token budget shortens the values but keeps the header, every FAIL line with its id, and Failed: N", () => {
  // Arrange: values long enough that the full text is well over 200 tokens.
  const plain = buildSummary(wide());

  // Act: a budget the shortened values can meet (about 4 characters per token).
  const budget = Math.ceil(plain.text.length / 4) - 40;
  const short = buildSummary(wide(), undefined, undefined, { tokenBudget: budget });

  // Assert: shorter, no failure dropped, ids and header kept, and it fits so no over-budget line.
  assert.ok(short.text.length < plain.text.length);
  assert.ok(short.text.includes("…"));
  assert.equal(failLines(short.text).length, 3);
  for (const { id } of short.failures) assert.ok(short.text.includes(`[${id}]`));
  assert.equal(short.text.split("\n")[0], plain.text.split("\n")[0]);
  assert.equal(short.text.split("\n").filter((line) => line.startsWith("Failed: ")).join(), "Failed: 3");
  assert.ok(Math.ceil(short.text.length / 4) <= budget);
  assert.ok(!short.text.includes("Over budget"));
  // Assert: only the text is shortened; the failure fields stay whole.
  assert.deepEqual(short.failures, plain.failures);
});

test("a budget too small for even the FAIL lines keeps them all and adds an Over budget line", () => {
  // Act
  const tiny = buildSummary(wide(), undefined, undefined, { tokenBudget: 20 });
  const lines = tiny.text.split("\n");

  // Assert: every FAIL line, its id and the count survive; the values are gone; the overflow is said.
  assert.equal(failLines(tiny.text).length, 3);
  for (const { id } of tiny.failures) assert.ok(tiny.text.includes(`[${id}]`));
  assert.ok(!tiny.text.includes("expected "));
  assert.ok(lines.includes("Failed: 3"));
  assert.match(lines.at(-1) ?? "", /^Over budget: ~\d+ tokens \(budget 20\); explain\(id\) has the detail$/);
  assert.ok(tiny.text.length < buildSummary(wide()).text.length);
});

test("the Over budget count covers the whole text, including the Over budget line itself", () => {
  // Act
  const tiny = buildSummary(wide(), undefined, undefined, { tokenBudget: 20 });
  const claimed = Number(/Over budget: ~(\d+) tokens/.exec(tiny.text)?.[1]);

  // Assert: the number matches the final text, not the text before the line was added.
  assert.equal(claimed, Math.ceil(tiny.text.length / 4));
});

test("a cap never splits an emoji in an expected value", () => {
  // Arrange: values of emoji (two UTF-16 units each) that must be clipped.
  const emoji = "😀".repeat(60);
  const input = [failed("cart a", `AssertionError: expected ${emoji} to be ${emoji}`)];
  const plain = buildSummary(input);

  // Act: a budget that forces a value cap.
  const short = buildSummary(input, undefined, undefined, { tokenBudget: Math.ceil(plain.text.length / 4) - 20 });

  // Assert: clipped, and no lone surrogate is left (every high surrogate has its low one).
  assert.ok(short.text.includes("…"));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(short.text));
});

test("over budget the FLAKY lines collapse to one Flaky: N line before any expected or actual value is shortened", () => {
  // Arrange: three wide failures plus four flaky tests (failing now, passed before at the same code).
  const names = ["one", "two", "three", "four"].map((n) => `flaky ${n}`);
  const input = [...wide(), ...names.map((name) => failed(name, "boom"))];
  const flakyStats = new Map(names.map((name) => [`cart.spec.js > ${name}`, { passed: 1, runs: 2 }]));
  const plain = buildSummary(input, undefined, undefined, { flakyStats });
  const lines = plain.text.split("\n");
  const collapsed = lines.filter((line) => !line.startsWith("FLAKY ")).flatMap((line) => (line.startsWith("Failed:") ? ["Flaky: 4 (ignored)", line] : [line])).join("\n");

  // Act: a budget the collapsed text meets exactly, which the full text exceeds.
  const budget = Math.ceil(collapsed.length / 4);
  const short = buildSummary(input, undefined, undefined, { flakyStats, tokenBudget: budget });

  // Assert: the full text was over budget with four FLAKY lines; now one Flaky line, and every failure detail is intact.
  assert.equal(lines.filter((line) => line.startsWith("FLAKY ")).length, 4);
  assert.ok(Math.ceil(plain.text.length / 4) > budget);
  assert.equal(short.text, collapsed);
  assert.ok(!short.text.includes("…"));
  assert.ok(!short.text.includes("Over budget"));
});

test("a budget of zero, a negative budget or a non-finite one is ignored", () => {
  // Arrange
  const plain = buildSummary(wide()).text;

  // Act + Assert: none of these budgets shortens the text.
  for (const tokenBudget of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(buildSummary(wide(), undefined, undefined, { tokenBudget }).text, plain);
  }
});

test("buildDetails drops a framework frame line from the message but keeps an own-code frame line", () => {
  // Arrange: a message carrying one framework frame and one frame in the repo's own code.
  const message = [
    "AssertionError: expected 1 to be 2",
    "    at Object.<anonymous> (/repo/node_modules/vitest/dist/runner.js:10:5)",
    "    at test (/repo/cart.spec.js:18:62)",
  ].join("\n");

  // Act
  const [detail] = buildDetails([failed("cart a", message)]);

  // Assert: the guard removes only the framework line.
  assert.ok(detail.message.includes("expected 1 to be 2"));
  assert.ok(detail.message.includes("cart.spec.js:18:62"));
  assert.ok(!/node_modules|vitest\/dist/.test(detail.message));
});

test("the merged text keeps its line order, and a budget too small drops no header, Pinned, no-map, Baseline, FAIL or UNCOVERED line", () => {
  // Arrange: a run that knows the map, a no-map note and one uncovered function.
  const info = {
    mapTotal: 9,
    changedFunctions: 2,
    note: "No test map yet: ran all tests to build it.",
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 17, end: 19 }],
  };

  // Act
  const plain = buildSummary(wide(), undefined, 1000, info);
  const tiny = buildSummary(wide(), undefined, 1000, { ...info, tokenBudget: 20 });

  // Assert: header, Pinned, note, Baseline, FAIL blocks, UNCOVERED, Failed: N, in that order.
  const kinds = (text: string) =>
    text.split("\n").filter((line) => !line.startsWith("      ")).map((line) => line.split(/[ :]/)[0]);
  assert.deepEqual(kinds(plain.text), ["Ran", "Pinned", "No", "Baseline", "FAIL", "FAIL", "FAIL", "UNCOVERED", "Failed"]);
  assert.equal(plain.text.split("\n")[0], "Ran 3/9 tests · 2 changed functions · 1.00s");
  // Assert: under a tiny budget only the detail lines go, and the Over budget note comes last.
  assert.deepEqual(kinds(tiny.text), ["Ran", "Pinned", "No", "Baseline", "FAIL", "FAIL", "FAIL", "UNCOVERED", "Failed", "Over"]);
  assert.ok(tiny.text.includes("UNCOVERED cart.js:17-19 shippingFee (no test executes this)"));
  assert.ok(!tiny.text.includes("expected "));
});

test("the Pinned line shows the e2e values only when a result ran in the e2e layer", () => {
  // Arrange: the same results, once all unit and once with one e2e result.
  const unit: TestResult[] = results().map((r) => ({ ...r, layer: "unit" }));
  const mixed: TestResult[] = [...unit, { file: "e2e/cart.e2e.js", line: 3, name: "cart e2e", status: "passed", layer: "e2e", durationMs: 1 }];
  const pinned = (text: string) => text.split("\n").find((line) => line.startsWith("Pinned:"))!;

  // Assert: unit-only keeps the short line; an e2e result adds browser, viewport and hosts.
  assert.ok(!pinned(buildSummary(unit).text).includes("browser"));
  assert.ok(pinned(buildSummary(mixed).text).endsWith(" · browser chromium · viewport 1280x720 · hosts localhost,127.0.0.1,[::1]"));
});

test("skipped e2e tests print one SKIPPED line after the failure blocks and before UNCOVERED, which a tiny budget keeps", () => {
  // Arrange: two skipped e2e tests, one uncovered function and three failures.
  const info = {
    mapTotal: 9,
    changedFunctions: 2,
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 17, end: 19 }],
    skipped: [
      { id: "e2e/checkout.spec.ts > pays", functions: ["total"] },
      { id: "e2e/cart.spec.ts > adds", functions: ["total"] },
    ],
  };
  const skippedLine = "SKIPPED 2 e2e (depend on failing code)";
  const kinds = (text: string) =>
    text.split("\n").filter((line) => !line.startsWith("      ")).map((line) => line.split(/[ :]/)[0]);

  // Act
  const plain = buildSummary(wide(), undefined, 1000, info);
  const tiny = buildSummary(wide(), undefined, 1000, { ...info, tokenBudget: 20 });
  const none = buildSummary(wide(), undefined, 1000, { ...info, skipped: [] });

  // Assert: one count line, placed between the FAIL blocks and UNCOVERED (after the header, its Pinned controls line and the Baseline line).
  assert.equal(plain.text.split("\n").filter((line) => line === skippedLine).length, 1);
  assert.deepEqual(kinds(plain.text), ["Ran", "Pinned", "Baseline", "FAIL", "FAIL", "FAIL", "SKIPPED", "UNCOVERED", "Failed"]);
  // Assert: the token budget never drops it.
  assert.ok(tiny.text.split("\n").includes(skippedLine));
  assert.deepEqual(kinds(tiny.text), ["Ran", "Pinned", "Baseline", "FAIL", "FAIL", "FAIL", "SKIPPED", "UNCOVERED", "Failed", "Over"]);
  // Assert: an empty list prints nothing.
  assert.ok(!none.text.includes("SKIPPED"));
});

test("NOT TESTED lines print after SKIPPED and before UNCOVERED, are scrubbed in the fields, and survive any budget", () => {
  // Arrange: a skipped e2e test, an uncovered function and two platforms that could not run (one reason holds a secret).
  const info = {
    mapTotal: 9,
    changedFunctions: 2,
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 17, end: 19 }],
    skipped: [{ id: "e2e/checkout.spec.ts > pays", functions: ["total"] }],
    notTested: [{ platform: "ios" as const, reason: "no device" }, { platform: "tvos" as const, reason: "no runner hunter2" }],
  };
  const scrub = (text: string) => text.replaceAll("hunter2", "[secret]");
  const kinds = (text: string) => text.split("\n").filter((line) => !line.startsWith("      ")).map((line) => line.split(/[ :]/)[0]);

  // Act
  const plain = buildSummary(wide(), scrub, 1000, info);
  const tiny = buildSummary(wide(), scrub, 1000, { ...info, tokenBudget: 1 });
  const none = buildSummary(wide(), scrub, 1000, { ...info, notTested: [] });

  // Assert: one line per entry, between SKIPPED and UNCOVERED.
  assert.ok(plain.text.split("\n").includes("NOT TESTED ios: no device"));
  assert.ok(plain.text.split("\n").includes("NOT TESTED tvos: no runner [secret]"));
  assert.deepEqual(kinds(plain.text), ["Ran", "Pinned", "Baseline", "FAIL", "FAIL", "FAIL", "SKIPPED", "NOT", "NOT", "UNCOVERED", "Failed"]);
  // Assert: the field is scrubbed like every other.
  assert.deepEqual(plain.notTested, [{ platform: "ios", reason: "no device" }, { platform: "tvos", reason: "no runner [secret]" }]);
  // Assert: a budget too small for anything keeps every NOT TESTED line.
  assert.equal(tiny.text.split("\n").filter((line) => line.startsWith("NOT TESTED ")).length, 2);
  // Assert: an empty list prints nothing.
  assert.ok(!none.text.includes("NOT TESTED"));
});

test("NOT RUN lines print next to NOT TESTED, never count as passed or failed, and survive any budget", () => {
  // Arrange: a platform that could not run and two spec files no unit runner lists (one name holds a secret).
  const info = {
    mapTotal: 9,
    changedFunctions: 2,
    notTested: [{ platform: "ios" as const, reason: "no device" }],
    notRun: ["old.spec.js", "hunter2.test.js"],
  };
  const scrub = (text: string) => text.replaceAll("hunter2", "[secret]");

  // Act
  const plain = buildSummary(wide(), scrub, 1000, info);
  const tiny = buildSummary(wide(), scrub, 1000, { ...info, tokenBudget: 1 });
  const none = buildSummary(wide(), scrub, 1000, { ...info, notRun: [] });

  // Assert: one line per file, right after NOT TESTED, with the file scrubbed.
  const lines = plain.text.split("\n");
  const at = lines.indexOf("NOT TESTED ios: no device");
  assert.deepEqual(lines.slice(at + 1, at + 3), ["NOT RUN old.spec.js: no unit runner lists it", "NOT RUN [secret].test.js: no unit runner lists it"]);
  assert.deepEqual(plain.notRun, ["old.spec.js", "[secret].test.js"]);
  // Assert: a file that did not run adds nothing to the counts.
  assert.equal(plain.total, none.total);
  assert.equal(plain.passed, none.passed);
  assert.equal(plain.failed, none.failed);
  // Assert: a budget too small for anything keeps every NOT RUN line.
  assert.equal(tiny.text.split("\n").filter((line) => line.startsWith("NOT RUN ")).length, 2);
  // Assert: an empty list prints nothing.
  assert.ok(!none.text.includes("NOT RUN"));
});

test("coverageText prints one line per function with its range, tests and layer, and UNCOVERED for a function no test runs", () => {
  // Act
  const text = coverageText("cart.js", [
    { name: "total", start: 1, end: 3, tests: [{ id: "cart.spec.js > a", layer: "unit" }, { id: "cart.spec.js > b", layer: "e2e" }] },
    { name: "label", start: 9, end: 11, tests: [{ id: "cart.spec.js > c", layer: "unit" }] },
    { name: "shippingFee", start: 17, end: 19, tests: [] },
  ]);

  // Assert
  assert.equal(
    text,
    [
      "cart.js#total 1-3  ← 2 tests: cart.spec.js > a (unit), cart.spec.js > b (e2e)",
      "cart.js#label 9-11  ← 1 test: cart.spec.js > c (unit)",
      "cart.js#shippingFee 17-19  UNCOVERED",
    ].join("\n"),
  );
});

const shopTest = (name: string, status: "passed" | "failed", runtime: TestResult["runtime"], line = 7): TestResult => ({
  file: "e2e/shop.e2e.js",
  line,
  name,
  status,
  layer: "e2e",
  durationMs: 1,
  ...(status === "failed" ? { message: "AssertionError: expected 1 to be 2" } : {}),
  runtime,
});

test("a passing test with console entries prints one CONSOLE line with a stable w id; a failing one prints it under its FAIL block; a budget folds them and never drops it", () => {
  // Arrange: a passing test with a console error, a failing test with two failed requests, a clean passing test.
  const run = () => [
    shopTest("shop logs an error", "passed", [{ kind: "CONSOLE", text: "boom\n  at app.js:1" }]),
    shopTest("shop checkout", "failed", [{ kind: "NETWORK", text: "GET /api 500" }, { kind: "NETWORK", text: "GET /api/cart 404" }], 12),
    shopTest("shop is clean", "passed", undefined, 20),
  ];

  // Act
  const one = buildSummary(run());
  const two = buildSummary(run());
  const lines = one.text.split("\n");

  // Assert: one CONSOLE line with a well-formed id that is the same across runs.
  const consoleLine = lines.filter((l) => l.startsWith("CONSOLE  "));
  assert.equal(consoleLine.length, 1);
  assert.match(consoleLine[0], /^CONSOLE {2}e2e\/shop\.e2e\.js:7 shop logs an error \[w[0-9a-f]{8}\] 1 error: boom$/);
  assert.deepEqual(one.runtimeWarnings?.map((w) => w.id), two.runtimeWarnings?.map((w) => w.id));
  // Assert: the failing test's NETWORK line sits right under its FAIL block.
  const failAt = lines.findIndex((l) => l.startsWith("FAIL  e2e/shop.e2e.js:12 shop checkout"));
  assert.match(lines[failAt + 2], /^ *NETWORK {2}e2e\/shop\.e2e\.js:12 shop checkout \[w[0-9a-f]{8}\] 2 requests: GET \/api 500$/);
  // Assert: the full scrubbed entry list is kept, and warnings change no counts.
  assert.deepEqual(one.runtimeWarnings?.find((w) => w.kind === "NETWORK")?.entries, ["GET /api 500", "GET /api/cart 404"]);
  assert.equal(one.passed, 2);
  assert.equal(one.failed, 1);

  // Act: a budget the full text misses but the folded text meets.
  const budget = Math.ceil(one.text.length / 4) - 5;
  const short = buildSummary(run(), undefined, undefined, { tokenBudget: budget });
  // Assert: both lines fold into one count line, and the FAIL line stays.
  assert.ok(short.text.split("\n").includes("Runtime: 1 CONSOLE, 1 NETWORK (warnings)"));
  assert.ok(!short.text.includes("[w"));
  assert.equal(failLines(short.text).length, 1);
  // Assert: even a budget too small for anything keeps the folded line.
  const tiny = buildSummary(run(), undefined, undefined, { tokenBudget: 20 });
  assert.ok(tiny.text.split("\n").includes("Runtime: 1 CONSOLE, 1 NETWORK (warnings)"));
});

test("two warnings with the same file, name, kind and first entry get a -2 suffix on the second", () => {
  // Act
  const summary = buildSummary([shopTest("shop a", "passed", [{ kind: "CONSOLE", text: "boom" }]), shopTest("shop a", "passed", [{ kind: "CONSOLE", text: "boom" }])]);
  const [first, second] = summary.runtimeWarnings!.map((w) => w.id);

  // Assert
  assert.match(first, /^w[0-9a-f]{8}$/);
  assert.equal(second, `${first}-2`);
});
