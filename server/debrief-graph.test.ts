import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hunk } from "./debrief-git";
import type { Scenario } from "./debrief-coverage";
import { buildGraph, graphEdges, findFunctions, layoutGraph, pickBoxes } from "./debrief-graph";

test("findFunctions gives name and 1-based start and end lines, skipping braces in strings, templates and comments", () => {
  const text = [
    "function plain(a) {", //                       1
    '  const s = "}";', //                          2  brace in a string
    "  return s;", //                               3
    "}", //                                         4
    "const arrow = async (x) => {", //              5
    "  // } not a close", //                        6  brace in a comment
    `  return \`\${x} }\`;`, //                        7  brace in a template
    "};", //                                        8
    "class Box {", //                               9
    "  method(a) {", //                             10
    "    if (a) {", //                              11  not a method
    "      return 1;", //                           12
    "    }", //                                     13
    "    return 2;", //                             14
    "  }", //                                       15
    "}", //                                         16
  ].join("\n");

  assert.deepEqual(findFunctions(text), [
    { name: "plain", start: 1, end: 4 },
    { name: "arrow", start: 5, end: 8 },
    { name: "method", start: 10, end: 15 },
  ]);
});

const hunk = (newStart: number, newLines: number): Hunk => ({ oldStart: 0, oldLines: 0, newStart, newLines, removed: [] });

test("pickBoxes ranks functions by changed lines and adds if, switch and ternary branches with their arm ranges", () => {
  const a = [
    "function big(a) {", //                1
    "  if (a) {", //                       2  branch, arm 2-4
    "    a = 1;", //                        3
    "  }", //                               4
    "  const t = a?.b ?? 2;", //            5  optional chaining and ?? are not branches
    "  return a ? 1 : t;", //               6  ternary, one line
    "}", //                                 7
    "function small(x) {", //               8
    "  return x;", //                       9
    "}", //                                 10
  ].join("\n");
  const b = ["function pick(k) {", "  switch (k) {", "    case 1:", "      return 1;", "  }", "  return 0;", "}"].join("\n");
  const { boxes, problems } = pickBoxes([
    { path: "a.ts", headText: a, hunks: [hunk(2, 5), hunk(9, 1)], status: "M" },
    { path: "b.ts", headText: b, hunks: [hunk(2, 3)], status: "M" },
  ]);

  // big has 5 changed lines, pick 3, small 1; each function is followed by its branches in line order.
  assert.deepEqual(
    boxes.map((box) => [box.id, box.kind, box.start, box.end]),
    [
      ["a.ts#big", "function", 1, 7],
      ["a.ts:2", "branch", 2, 4],
      ["a.ts:6", "branch", 6, 6],
      ["b.ts#pick", "function", 1, 7],
      ["b.ts:2", "branch", 2, 5],
      ["a.ts#small", "function", 8, 10],
    ],
  );
  assert.deepEqual(problems, []);
});

test("pickBoxes skips test, non-TS and deleted files, counts every line of an added file, and caps at 10 boxes", () => {
  const fn = (name: string) => `function ${name}() {\n  return 1;\n}`;
  const many = Array.from({ length: 12 }, (_, i) => `function f${String(i).padStart(2, "0")}() {\n  return 1;\n}`).join("\n");
  const small = pickBoxes([
    { path: "a.test.ts", headText: fn("t"), hunks: [hunk(1, 3)], status: "M" },
    { path: "a.spec.ts", headText: fn("s"), hunks: [hunk(1, 3)], status: "M" },
    { path: "notes.md", headText: fn("m"), hunks: [hunk(1, 3)], status: "M" },
    { path: "gone.ts", headText: fn("g"), hunks: [], status: "D" },
    { path: "two.ts", headText: fn("two"), hunks: [hunk(1, 2)], status: "M" },
    { path: "new.ts", headText: fn("added"), hunks: [], status: "A" },
  ]);
  // The added file counts all 3 lines, so it outranks the modified one with 2.
  assert.deepEqual(small.boxes.map((box) => box.id), ["new.ts#added", "two.ts#two"]);

  const capped = pickBoxes([{ path: "many.ts", headText: many, hunks: [], status: "A" }]);
  assert.equal(capped.boxes.length, 10);
  assert.deepEqual(capped.problems, ["graph: 12 boxes found, kept 10"]);
});

test("pickBoxes gives a branch to its innermost function only, and keeps one box per id when functions share a name", () => {
  const text = [
    "function outer() {", //            1
    "  const inner = () => {", //       2
    "    if (a) {", //                  3  belongs to inner
    "      a = 1;", //                  4
    "    }", //                         5
    "  };", //                          6
    "  return inner();", //             7
    "}", //                             8
    "function other() {", //            9
    "  const inner = () => {", //       10  same name as the first inner
    "    return 1;", //                 11
    "  };", //                          12
    "  return inner();", //             13
    "}", //                             14
  ].join("\n");
  const { boxes } = pickBoxes([{ path: "a.ts", headText: text, hunks: [], status: "A" }]);
  const ids = boxes.map((box) => box.id);

  assert.equal(new Set(ids).size, ids.length, `ids repeat: ${ids.join(", ")}`);
  assert.deepEqual(ids.filter((id) => id.includes(":")), ["a.ts:3"]);
  assert.deepEqual(boxes.filter((box) => box.id === "a.ts#inner").map((box) => box.start), [2]);
  const edges = graphEdges(boxes, [{ path: "a.ts", headText: text, hunks: [], status: "A" }]);
  assert.equal(new Set(edges.map((e) => `${e.from}>${e.to}`)).size, edges.length, "an edge repeats");
});

test("graphEdges links callers to callees and functions to their branches, ignoring calls in strings and comments", () => {
  const text = [
    "function a(x) {", //             1
    "  if (x) {", //                  2  branch of a
    "    return b(x);", //            3  real call
    "  }", //                         4
    '  return "c(1)"; // c(2)', //    5  c only in a string and a comment
    "}",  //                          6
    "function b(x) {", //             7
    "  return c(x);", //              8
    "}", //                           9
    "function c(x) {", //             10
    "  return x;", //                 11
    "}", //                           12
  ].join("\n");
  const files = [{ path: "m.ts", headText: text, hunks: [hunk(1, 12)], status: "M" }];
  const { boxes } = pickBoxes(files);

  assert.deepEqual(
    graphEdges(boxes, files).map((e) => [e.from, e.to, e.kind]),
    [
      ["m.ts#a", "m.ts#b", "call"],
      ["m.ts#a", "m.ts:2", "contains"],
      ["m.ts#b", "m.ts#c", "call"],
    ],
  );
});

test("layoutGraph puts callers above callees on integer coordinates, survives a cycle, and repeats exactly", () => {
  const text = [
    "function a() {", "  return b();", "}",
    "function b() {", "  return c();", "}",
    "function c() {", "  return 1;", "}",
  ].join("\n");
  const files = [{ path: "m.ts", headText: text, hunks: [hunk(1, 9)], status: "M" }];
  const { boxes } = pickBoxes(files);
  const layout = layoutGraph(boxes, graphEdges(boxes, files));

  assert.deepEqual(layout.boxes.map((box) => [box.id, box.layer]), [["m.ts#a", 0], ["m.ts#b", 1], ["m.ts#c", 2]]);
  for (const box of layout.boxes) for (const n of [box.x, box.y, box.width, box.height]) assert.ok(Number.isInteger(n));
  assert.ok(Number.isInteger(layout.width) && Number.isInteger(layout.height));
  assert.deepEqual(layoutGraph(boxes, graphEdges(boxes, files)), layout);

  // c calling a closes a loop: it must still finish, with every box on a layer.
  const loop = text.replace("return 1;", "return a();");
  const loopFiles = [{ path: "m.ts", headText: loop, hunks: [hunk(1, 9)], status: "M" }];
  const looped = pickBoxes(loopFiles).boxes;
  const flat = layoutGraph(looped, graphEdges(looped, loopFiles));
  assert.deepEqual(flat.boxes.map((box) => box.layer), [0, 1, 2]);
});

test("buildGraph labels boxes, drops unknown ids, lights boxes by body lines, and finds each box's base range", () => {
  const head = [
    "const LOAD = 1;", //            1  added since base
    "function run(a) {", //          2
    "  if (a) {", //                 3  branch, arm 3-5
    "    a = 1;", //                 4  changed
    "  }", //                        5
    "  return a ? 2 : 3;", //        6  ternary
    "}", //                          7
    "function fresh() {", //         8  not in base
    "  return 1;", //                9
    "}", //                          10
  ].join("\n");
  const base = ["function run(a) {", "  if (a) {", "    a = 0;", "  }", "  return a ? 2 : 3;", "}"].join("\n");
  const hunks: Hunk[] = [
    { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, removed: [] },
    { oldStart: 3, oldLines: 1, newStart: 4, newLines: 1, removed: ["    a = 0;"] },
    { oldStart: 6, oldLines: 0, newStart: 8, newLines: 3, removed: [] },
  ];
  const pick = ["function pick(k) {", "  switch (k) {", "    case 1:", "      return 1;", "  }", "}"].join("\n");
  const files = [
    { path: "m.ts", headText: head, baseText: base, hunks, status: "M" },
    { path: "s.ts", headText: pick, hunks: [], status: "A" },
  ];
  const scenario = (name: string, lines: number[]): Scenario => ({ name, file: "m.test.ts", passed: true, lines: { "m.ts": lines } });
  const scenarios = [
    scenario("load only", [1, 2, 8]), // module load and declaration lines
    scenario("enter if", [4]), //        a line in the if arm
    scenario("ternary", [6, 8]), //      the ternary line, and fresh's declaration
    scenario("fresh body", [9]),
  ];

  const { graph, problems } = buildGraph(files, scenarios, [
    { id: "m.ts#run", label: "Run it", scenario: "enter if" },
    { id: "nope", label: "Ghost" },
  ]);

  assert.deepEqual(problems, ["boxes[1]: nope is not a box in this graph"]);
  const box = (id: string) => graph.boxes.find((b) => b.id === id)!;
  assert.deepEqual(
    graph.boxes.map((b) => [b.id, b.label]),
    [
      ["s.ts#pick", "pick"], //        6 changed lines (added file)
      ["s.ts:2", "switch L2"],
      ["m.ts#fresh", "fresh"], //       3
      ["m.ts#run", "Run it"], //        1
      ["m.ts:3", "if L3"],
      ["m.ts:6", "?: L6"],
    ],
  );
  assert.equal(box("m.ts#run").scenario, "enter if");

  // Only body lines light a box: line 1 and the declarations 2 and 8 light nothing.
  assert.deepEqual(graph.reached, {
    "load only": [],
    "enter if": ["m.ts#run", "m.ts:3"],
    ternary: ["m.ts#run", "m.ts:6"],
    "fresh body": ["m.ts#fresh"],
  });

  // fresh has no base function; the added file is all new, and so is its switch.
  assert.deepEqual([box("m.ts#fresh").isNew, box("s.ts#pick").isNew, box("s.ts:2").isNew], [true, true, true]);
  assert.deepEqual([box("m.ts#run").isNew, box("m.ts:3").isNew, box("m.ts:6").isNew], [false, false, false]);
  // Head lines shifted by one added line: run 2-7 was 1-6, the if arm 3-5 was 2-4, the ternary 6 was 5.
  assert.deepEqual(box("m.ts#run").base, { start: 1, end: 6 });
  assert.deepEqual(box("m.ts:3").base, { start: 2, end: 4 });
  assert.deepEqual(box("m.ts:6").base, { start: 5, end: 5 });
  assert.equal(box("m.ts#fresh").base, undefined);
  const plain = (html: string) => html.replace(/<[^>]+>/g, "");
  assert.equal(plain(box("m.ts:3").baseHtml!), "  if (a) {\n    a = 0;\n  }");
  assert.equal(plain(box("m.ts:3").headHtml), "  if (a) {\n    a = 1;\n  }");
  assert.equal(box("m.ts#fresh").baseHtml, undefined);
});
