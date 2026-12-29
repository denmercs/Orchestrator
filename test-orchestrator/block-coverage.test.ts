import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Session } from "node:inspector";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fileLines, type MapData } from "../server/coverage-reader.ts";
import { buildMap } from "./map.ts";
import { blocksFromCoverage, blocksOf, hitsOf, type V8Script } from "./coverage-map.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "blocks").replaceAll("\\", "/");
const fixture = join(root, "branch.js");
const original = readFileSync(fixture, "utf8");
// The spans end in `~line:col-line` (the block identity: start line:column and end line); the line spans are what these tests compare.
const plain = (spans: string[]) => spans.map((s) => s.replace(/~.*$/, ""));

// The fixture modules' exports, as the tests call them.
type FixtureModule = Record<string, (n: number) => unknown>;
// The CDP replies this test reads.
type CdpReply = { result: (V8Script & { scriptId: string })[]; scriptSource: string };

// Runs the fixture in this process under real V8 detailed coverage: pick(1) and sign(1) run, never() does not.
async function record(file = fixture, run: (mod: FixtureModule) => void = (mod) => {
  mod.pick(1);
  return mod.sign(1);
}): Promise<V8Script[]> {
  const session = new Session();
  session.connect();
  const call = (method: string, params?: object) =>
    new Promise<CdpReply>((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result as CdpReply))));
  try {
    await call("Profiler.enable");
    await call("Debugger.enable");
    await call("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
    const url = `${pathToFileURL(file).href}?run=${Math.random()}`;
    const mod = await import(url);
    run(mod);
    const { result } = await call("Profiler.takePreciseCoverage");
    const scripts: V8Script[] = [];
    for (const script of result) {
      if (script.url !== url) continue;
      const { scriptSource } = await call("Debugger.getScriptSource", { scriptId: script.scriptId });
      // Report the script under its plain file URL, as it would be without the cache-busting query.
      scripts.push({ ...script, url: pathToFileURL(file).href, source: scriptSource });
    }
    await call("Profiler.stopPreciseCoverage");
    return scripts;
  } finally {
    session.disconnect();
  }
}

test("the untaken branch of a function that ran is a line span, and a function that never ran gives none", async () => {
  // Arrange: real V8 output; pick() skips its fall-through return, sign() skips its else, never() does not run.
  const scripts = await record();

  // Act
  const blocks = blocksOf(scripts, { root });

  // Assert: 1-based inclusive original lines; nothing for never() (lines 17-22).
  assert.deepEqual(plain(blocks), ["branch.js:11-13@s", "branch.js:4-5@s"]);
});

test("the same spans come out through an inline source map, in original lines", async () => {
  // Arrange: the script shifted down two lines, with an inline map giving every generated line back its original line.
  const [script] = await record();
  const shift = "\n\n";
  const shifted = (n: number) => (n === 0 ? 0 : n + shift.length);
  const mappings = `;;AAAA${";AACA".repeat(original.split("\n").length - 1)}`;
  const map = { version: 3, sources: ["branch.js"], names: [], mappings };
  const inline = `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}`;
  const mapped: V8Script = {
    ...script,
    source: shift + script.source + inline,
    functions: script.functions.map((fn) => ({ ...fn, ranges: fn.ranges.map((r) => ({ ...r, startOffset: shifted(r.startOffset), endOffset: shifted(r.endOffset) })) })),
  };

  // Act
  const blocks = blocksOf([mapped], { root });

  // Assert
  assert.deepEqual(plain(blocks), ["branch.js:11-13@s", "branch.js:4-5@s"]);
});

test("hitsOf carries the blocks, and gives none when the ranges are function-only", async () => {
  // Arrange
  const [script] = await record();
  const functionOnly = { ...script, functions: script.functions.map((fn) => ({ ...fn, ranges: fn.ranges.slice(0, 1) })) };

  // Act / Assert
  assert.deepEqual(plain(hitsOf([script], { root }).blocks), ["branch.js:11-13@s", "branch.js:4-5@s"]);
  assert.deepEqual(hitsOf([functionOnly], { root }).blocks, []);
});

// The Jest setup file loaded outside Jest, driven through its hooks the way jest.test.ts does, against the real fixture under V8.
test("the Jest coverage setup writes the never-run blocks of the functions a test ran on its dump line", async () => {
  // Arrange: Jest's globals, an env pointing at a dump, and the setup file loaded fresh.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "testorch-blocks-")));
  const dump = join(dir, "coverage.jsonl");
  const hooks: { beforeEach: (() => Promise<void>)[]; afterEach: (() => Promise<void>)[] } = { beforeEach: [], afterEach: [] };
  const globals = globalThis as Record<string, unknown>;
  globals.beforeEach = (fn: () => Promise<void>) => hooks.beforeEach.push(fn);
  globals.afterEach = (fn: () => Promise<void>) => hooks.afterEach.push(fn);
  globals.expect = { getState: () => ({ currentTestName: "branches", testPath: join(root, "branch.spec.js") }) };
  process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP = dump;
  process.env.TEST_ORCHESTRATOR_ROOT = root;
  let setup: { default: { disconnect: () => void } } | undefined;
  try {
    setup = await import("./jest-coverage-setup.cjs");
    const mod = await import(`${pathToFileURL(fixture).href}?jest=${Math.random()}`);

    // Act: one test that runs pick(1) and sign(1), so only their untaken branches are unrun.
    for (const hook of hooks.beforeEach) await hook();
    mod.pick(1);
    mod.sign(1);
    for (const hook of hooks.afterEach) await hook();

    // Assert: the functions it ran, and the unrun spans inside them (nothing for never(), which did not run).
    const [entry] = readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(entry.functions, ["branch.js#pick", "branch.js#sign"]);
    assert.deepEqual(plain(entry.blocks), ["branch.js:11-13@s", "branch.js:4-5@s"]);
  } finally {
    setup?.default.disconnect();
    delete process.env.TEST_ORCHESTRATOR_COVERAGE_DUMP;
    delete process.env.TEST_ORCHESTRATOR_ROOT;
    for (const name of ["beforeEach", "afterEach", "expect"]) delete globals[name];
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocksFromCoverage fetches a script's source once per script id and only for scripts with unrun blocks", async () => {
  // Arrange: recorded output without sources, plus a counting source getter, as the Vitest setup uses it.
  const [script] = await record();
  const { source, ...bare } = script;
  const noBlocks = { url: bare.url.replace("branch.js", "other.js"), scriptId: "9", functions: [{ functionName: "x", ranges: [{ startOffset: 0, endOffset: 5, count: 1 }] }] };
  const asked: string[] = [];

  // Act
  const blocks = await blocksFromCoverage([{ ...bare, scriptId: "7" }, noBlocks], { root, getSource: async (id: string) => {
    asked.push(id);
    return source!;
  } });

  // Assert
  assert.deepEqual(plain(blocks), ["branch.js:11-13@s", "branch.js:4-5@s"]);
  assert.deepEqual(asked, ["7"]);
});

// Real V8 output all the way to the gutter: blocksOf -> buildMap -> fileLines.
async function gutters(file: string, name: string, run: (mod: FixtureModule) => void, fns: [string, number, number][]) {
  const blocks = blocksOf(await record(join(root, file), run), { root });
  const ranges = fns.map(([fn, start, end]) => ({ file, name: fn, start, end }));
  const map = buildMap([{ id: `${name} > t`, file: name, line: 1, functions: ranges.filter((r) => r.name !== "never").map((r) => `${file}#${r.name}`), blocks }], ranges);
  return fileLines(file, readFileSync(join(root, file), "utf8"), map as unknown as MapData);
}

test("an if with one branch taken is half on the if line and untested on the untaken branch, from real V8 output", async () => {
  // Act: pick(1) takes the if; the fall-through return never runs. sign(1) skips its else.
  const lines = await gutters("branch.js", "branch.spec.js", (mod) => {
    mod.pick(1);
    return mod.sign(1);
  }, [["pick", 1, 6], ["sign", 8, 14], ["never", 16, 21]]);

  // Assert: pick: the closing brace of the if ran, the fall-through return did not
  assert.deepEqual(lines.slice(0, 6).map((l) => l.gutter), ["tested", "tested", "tested", "half", "untested", "tested"]);
  assert.equal(lines[3].branches, "1 of 2 branches");
  // Assert: sign: the else line ran its condition, its body did not
  assert.deepEqual(lines.slice(7, 14).map((l) => l.gutter), ["tested", "tested", "tested", "half", "untested", "untested", "tested"]);
  // Assert: never() did not run, so nothing is half
  assert.equal(lines[17].gutter, "untested");
});

test("a one-line if and a ternary with an arm skipped are half tested, not untested", async () => {
  // Act: early(1) takes neither the early return nor the "big" arm
  const lines = await gutters("inline.js", "inline.spec.js", (mod) => mod.early(1), [["early", 1, 5]]);

  // Assert: both lines ran, so both are half
  assert.deepEqual(lines.slice(0, 5).map((l) => l.gutter), ["tested", "half", "half", "tested", "tested"]);
  assert.equal(lines[1].branches, "1 of 2 branches");
});

test("two tests that took opposite arms of a one-line ternary leave the line tested, while one test alone leaves it half", async () => {
  // Arrange: real V8 output of t(1) (the "big" arm unrun) and of t(9) (the "small" arm unrun), recorded in separate runs.
  const file = join(root, "ternary.js");
  const ranges = [{ file: "ternary.js", name: "t", start: 1, end: 3 }];
  const source = readFileSync(file, "utf8");
  const small = blocksOf(await record(file, (mod) => mod.t(1)), { root });
  const big = blocksOf(await record(file, (mod) => mod.t(9)), { root });
  const test = (id: string, blocks: string[]) => ({ id, file: "ternary.spec.js", line: 1, functions: ["ternary.js#t"], blocks });

  // Act
  const both = buildMap([test("a > small", small), test("a > big", big)], ranges);
  const one = buildMap([test("a > small", small)], ranges);

  // Assert: the arms differ, so no test left both unrun; alone, the small test leaves the "big" arm unrun
  assert.notDeepEqual(small, big);
  assert.equal(fileLines("ternary.js", source, both as unknown as MapData)[1].gutter, "tested");
  assert.equal(fileLines("ternary.js", source, one as unknown as MapData)[1].gutter, "half");
});

// A column-accurate identity source map: every character of every line maps back to itself.
const vlq = (n: number) => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v) digit |= 32;
    out += chars[digit];
  } while (v);
  return out;
};
function identityMap(text: string, shiftLines: number) {
  let prevCol = 0;
  const lines = text.split("\n").map((line, i) => {
    const segments: string[] = [];
    let genCol = 0;
    for (let col = 0; col < Math.max(line.length, 1); col++) {
      segments.push(vlq(col - genCol) + vlq(0) + vlq(col === 0 && i > 0 ? 1 : 0) + vlq(col - prevCol));
      genCol = col;
      prevCol = col;
    }
    return segments.join(",");
  });
  return { version: 3, sources: ["ternary.js"], names: [], mappings: ";".repeat(shiftLines) + lines.join(";") };
}

test("the same unrun arm recorded raw and through a source map over shifted code is one span after merging", async () => {
  // Arrange: t(1) leaves the "big" arm unrun in both recordings; the second runs shifted two lines down behind an inline map.
  const file = join(root, "ternary.js");
  const source = readFileSync(file, "utf8");
  const ranges = [{ file: "ternary.js", name: "t", start: 1, end: 3 }];
  const [script] = await record(file, (mod) => mod.t(1));
  const shift = "\n\n";
  const inline = `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(identityMap(script.source!, shift.length))).toString("base64")}`;
  const shifted: V8Script = {
    ...script,
    source: shift + script.source + inline,
    functions: script.functions.map((fn) => ({ ...fn, ranges: fn.ranges.map((r) => ({ ...r, startOffset: r.startOffset + shift.length, endOffset: r.endOffset + shift.length })) })),
  };
  const raw = blocksOf([script], { root });
  const mapped = blocksOf([shifted], { root });
  const test = (id: string, blocks: string[]) => ({ id, file: "ternary.spec.js", line: 1, functions: ["ternary.js#t"], blocks });

  // Act
  const merged = buildMap([test("vitest > t", raw), test("app > t", mapped)], ranges);

  // Assert: both runners name the block alike, so neither test ran it and the line stays half tested
  assert.deepEqual(mapped, raw);
  assert.equal(fileLines("ternary.js", source, merged as unknown as MapData)[1].gutter, "half");
});

test("the same unrun arm recorded raw and through typescript.transpileModule's token-grained map is one span after merging", async () => {
  // Arrange: t(1) leaves the "big" arm unrun in both recordings; the second runs ES5 output (other columns and token boundaries).
  const file = join(root, "ternary.js");
  const source = readFileSync(file, "utf8");
  const ranges = [{ file: "ternary.js", name: "t", start: 1, end: 3 }];
  const ts = (await import("typescript")).default;
  const { outputText } = ts.transpileModule(source, {
    fileName: "ternary.js",
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES5, inlineSourceMap: true, allowJs: true },
  });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "block-keys-")));
  try {
    const transformed = join(dir, "ternary.mjs");
    writeFileSync(transformed, outputText);
    const raw = blocksOf(await record(file, (mod) => mod.t(1)), { root });
    const [script] = await record(transformed, (mod) => mod.t(1));
    const mapped = blocksOf([{ ...script, url: pathToFileURL(file).href }], { root });
    const test = (id: string, blocks: string[]) => ({ id, file: "ternary.spec.js", line: 1, functions: ["ternary.js#t"], blocks });

    // Act
    const merged = buildMap([test("e2e > t", raw), test("vitest > t", mapped)], ranges);

    // Assert: both runners name the arm alike, so neither test ran it and the line stays half tested
    assert.ok(raw.length > 0 && mapped.length > 0);
    assert.deepEqual(mapped, raw);
    assert.equal(fileLines("ternary.js", source, merged as unknown as MapData)[1].gutter, "half");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a block TypeScript reformats gets the same key and edge flags as the raw run, from the original source", async () => {
  // Arrange: sign(-1) leaves the `if` arm (lines 9-11, ending before `else` on line 11) unrun; early(1) leaves the one-line `return "neg"` unrun.
  // ES5 embeds the original in the map (`sourcesContent`); ES2022 leaves it out, so the flags come from the repo file.
  const ts = (await import("typescript")).default;
  const cases = [
    { target: ts.ScriptTarget.ES5, inlineSources: true },
    { target: ts.ScriptTarget.ES2022, inlineSources: false },
  ];
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "block-flags-")));
  try {
    for (const { target, inlineSources } of cases) {
      const targets: [string, (mod: FixtureModule) => void, { file: string; name: string; start: number; end: number }[]][] = [
        ["branch.js", (mod: FixtureModule) => mod.sign(-1), [{ file: "branch.js", name: "sign", start: 8, end: 14 }]],
        ["inline.js", (mod: FixtureModule) => mod.early(1), [{ file: "inline.js", name: "early", start: 1, end: 5 }]],
      ];
      for (const [name, run, ranges] of targets) {
        const file = join(root, name);
        const source = readFileSync(file, "utf8");
        const { outputText } = ts.transpileModule(source, {
          fileName: name,
          compilerOptions: { module: ts.ModuleKind.ESNext, target, inlineSourceMap: true, inlineSources, allowJs: true },
        });
        const transformed = join(dir, `${target}-${name.replace(".js", ".mjs")}`);
        writeFileSync(transformed, outputText);
        const raw = blocksOf(await record(file, run), { root });
        const [script] = await record(transformed, run);
        const mapped = blocksOf([{ ...script, url: pathToFileURL(file).href }], { root });
        const fn = ranges[0].name;
        const entry = (id: string, blocks: string[]) => ({ id, file: "x.spec.js", line: 1, functions: [`${name}#${fn}`], blocks });

        // Act
        const mappedOnly = buildMap([entry("vitest > a", mapped)], ranges);
        const merged = buildMap([entry("e2e > a", raw), entry("vitest > a", mapped)], ranges);

        // Assert: both runners name the block alike (flags included), and the merged map keeps it unrun
        const label = `${name} target ${target} inlineSources ${inlineSources}`;
        assert.ok(raw.length > 0, label);
        assert.deepEqual(mapped, raw, label);
        for (const map of [mappedOnly, merged]) assert.ok(map.blocks?.[name]?.length, label);
        if (name === "branch.js") {
          // line 11 (`} else {`) ran partly: half tested, not untested
          for (const map of [mappedOnly, merged]) assert.equal(fileLines(name, source, map as unknown as MapData)[10].gutter, "half", label);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a block whose end line has no mapping of its own takes its end edge from the nearest earlier entry, without a distance", () => {
  // Arrange: the block runs from `{` on generated line 1 to `}` on line 3. Line 3 has no mapping, so the end entry sits on line 2, at the token `g`
  // (column 4). Nothing follows the block in the original, so only the start edge (code before the `{`) is partial.
  const generated = "function f(n) {\n  if (n) {\n    g();\n  }\n}\n";
  const originalText = "function f(n) {\n  if (n) {\n    g();\n  }\n}\n";
  const mappings = `;${vlq(2)}${vlq(0)}${vlq(1)}${vlq(2)},${vlq(7)}${vlq(0)}${vlq(0)}${vlq(7)};${vlq(4)}${vlq(0)}${vlq(1)}${vlq(-5)};;`;
  const map = { version: 3, sources: ["branch.js"], sourcesContent: [originalText], names: [], mappings };
  const open = generated.indexOf("{", generated.indexOf("if"));
  const closeAt = generated.indexOf("}", open) + 1;
  const script: V8Script = {
    url: pathToFileURL(fixture).href,
    source: `${generated}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}`,
    functions: [{ functionName: "f", ranges: [{ startOffset: 0, endOffset: generated.length, count: 1 }, { startOffset: open, endOffset: closeAt, count: 0 }] }],
  };

  // Act
  const spans = blocksOf([script], { root });

  // Assert: `@s` only; reading the original at the earlier entry's column would keep `g();` as code after the block and add a false `e`
  assert.deepEqual(spans, ["branch.js:2-3@s~2:9-3"]);
});

test("an unrun block that ends in a multi-character token with nothing after it has no end flag, through a real transform", async () => {
  // Arrange: tail(1) leaves the `other` arm of the ternary unrun. It ends the line (no semicolon in the original), so only its start edge is partial;
  // TypeScript adds a `;` after it, and the map's last entry for the arm is the start of the token, five characters back.
  const ts = (await import("typescript")).default;
  const file = join(root, "tail.js");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "block-tail-")));
  try {
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: "tail.js",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, inlineSourceMap: true, allowJs: true },
    });
    const transformed = join(dir, "tail.mjs");
    writeFileSync(transformed, outputText);
    const raw = blocksOf(await record(file, (mod) => mod.tail(1)), { root });
    const [script] = await record(transformed, (mod) => mod.tail(1));

    // Act
    const mapped = blocksOf([{ ...script, url: pathToFileURL(file).href }], { root });

    // Assert: same key as the raw run, with `@s` only (a one-character end column would read `ther` as code after the block and add `e`)
    assert.equal(raw.length, 1);
    assert.match(raw[0], /^tail.js:4-4@s~/);
    assert.deepEqual(mapped, raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a block whose original line cannot be found keeps the edge flags worked out on the generated text", () => {
  // Arrange: the same hand-built map, but the embedded original is one line long, so original lines 2-3 are missing.
  const generated = "function f(n) {\n  if (n) {\n    g();\n  }\n}\n";
  const mappings = `;${vlq(2)}${vlq(0)}${vlq(1)}${vlq(2)},${vlq(7)}${vlq(0)}${vlq(0)}${vlq(7)};${vlq(4)}${vlq(0)}${vlq(1)}${vlq(-5)};;`;
  const map = { version: 3, sources: ["branch.js"], sourcesContent: ["function f(n) {"], names: [], mappings };
  const open = generated.indexOf("{", generated.indexOf("if"));
  const script: V8Script = {
    url: pathToFileURL(fixture).href,
    source: `${generated}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}`,
    functions: [{ functionName: "f", ranges: [{ startOffset: 0, endOffset: generated.length, count: 1 }, { startOffset: open, endOffset: generated.indexOf("}", open) + 1, count: 0 }] }],
  };

  // Act
  const spans = blocksOf([script], { root });

  // Assert: the generated text has code before the `{` and nothing after the `}`, so `@s`; empty flags would drop it
  assert.deepEqual(spans, ["branch.js:2-3@s~2:9-3"]);
});
