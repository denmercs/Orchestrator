import assert from "node:assert/strict";
import { test } from "node:test";
import { highlightLines, isHighlighted } from "./debrief-highlight";

const none = () => false;

test("wraps keywords, strings, comments and numbers in spans", () => {
  const [line] = highlightLines('const a = "x"; // note', "a.ts", none);
  assert.ok(line.includes('<span class="k">const</span>'));
  assert.ok(line.includes('<span class="s">&quot;x&quot;</span>'));
  assert.ok(line.includes('<span class="c">// note</span>'));
  const [num] = highlightLines("return 42;", "a.ts", none);
  assert.ok(num.includes('<span class="n">42</span>'));
});

test("a block comment and a template string spanning lines are closed and reopened per line", () => {
  const block = highlightLines("/* a\nb */ x", "a.ts", none);
  assert.equal(block.length, 2);
  assert.equal(block[0], '<span class="c">/* a</span>');
  assert.ok(block[1].startsWith('<span class="c">b */</span>'));
  const tpl = highlightLines("`one\ntwo`;", "a.ts", none);
  assert.equal(tpl[0], '<span class="s">`one</span>');
  assert.equal(tpl[1], '<span class="s">two`</span>;');
});

test("escapes < and & in code and in strings", () => {
  const [line] = highlightLines('a < b && "<i>"', "a.ts", none);
  assert.ok(line.includes("&lt;"));
  assert.ok(line.includes("&amp;&amp;"));
  assert.ok(!line.includes("<i>"));
  assert.ok(line.includes("&lt;i&gt;"));
});

test("wraps identifiers as symbols and marks the defined ones", () => {
  const [line] = highlightLines("foo(bar)", "a.ts", (name) => name === "foo");
  assert.ok(line.includes('<span class="sym def" data-sym="foo">foo</span>'));
  assert.ok(line.includes('<span class="sym" data-sym="bar">bar</span>'));
});

test("a backslash escape does not end a string", () => {
  const [line] = highlightLines('"a\\"b" x', "a.ts", none);
  assert.ok(line.includes('<span class="s">&quot;a\\&quot;b&quot;</span>'));
});

test("non-TS paths are plain escaped lines, one per line", () => {
  assert.deepEqual(highlightLines("# const <a>\nb & c", "README.md", none), ["# const &lt;a&gt;", "b &amp; c"]);
  assert.equal(isHighlighted("README.md"), false);
  assert.equal(isHighlighted("src/x.tsx"), true);
});

test("output is deterministic", () => {
  const text = "const a = `x`;\n/* y */";
  assert.deepEqual(highlightLines(text, "a.ts", none), highlightLines(text, "a.ts", none));
});
