import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask } from "./claude-cli";
import type { Observation } from "./corrections";
import { CORRECTION_CATEGORIES } from "./memory";
import { haikuClassifier, haikuMatcher } from "./correction-classifier";

const obs = (id: string, text: string): Observation => ({ id, source: "finding", story: "S1", date: "2026-01-01", link: "l", text });
const batch = [obs("a1", "missing test for parse"), obs("b2", "uses any")];
const context = { areas: ["server", "shared"], phrases: { testing: ["add a regression test"], types: ["avoid any"] } };

function fakeAsk(text: string, costUsd = 0.001) {
  const calls: { system: string; prompt: string }[] = [];
  const ask: Ask = async (system, prompt) => {
    calls.push({ system, prompt });
    return { text, costUsd };
  };
  return { ask, calls };
}

test("asks once with categories, areas, vocabulary and the observations", async () => {
  const { ask, calls } = fakeAsk('{"filings":[]}');
  await haikuClassifier(ask)(batch, context);
  assert.equal(calls.length, 1);
  const { system, prompt } = calls[0];
  for (const category of CORRECTION_CATEGORIES) assert.ok(system.includes(category), category);
  for (const area of context.areas) assert.ok(system.includes(area), area);
  assert.ok(system.includes("add a regression test") && system.includes("avoid any"));
  assert.match(system, /JSON/);
  for (const o of batch) assert.ok(prompt.includes(o.id) && prompt.includes(o.text));
});

test("parses the reply, tolerates a json fence, skips entries without an id or phrase, and passes the cost through", async () => {
  const filings = [
    { id: "a1", category: "testing", area: "server", phrase: "add a regression test" },
    { id: "b2", category: "types", area: null, phrase: "avoid any" },
    { category: "types", area: null, phrase: "no id" },
    { id: "c3", category: "types", area: null },
  ];
  const { ask } = fakeAsk(`\`\`\`json\n${JSON.stringify({ filings })}\n\`\`\``, 0.0045);
  const result = await haikuClassifier(ask)(batch, context);
  assert.deepEqual(result.filings, [filings[0], filings[1]]);
  assert.equal(result.costUsd, 0.0045);
});

test("an unparseable reply throws a clear error that still reports what it cost", async () => {
  const { ask } = fakeAsk("sorry, I cannot do that", 0.002);
  await assert.rejects(haikuClassifier(ask)(batch, context), (error: Error & { costUsd?: number }) => {
    assert.match(error.message, /not valid JSON/i);
    assert.equal(error.costUsd, 0.002);
    return true;
  });
});

test("a failed ask propagates", async () => {
  const ask: Ask = async () => {
    throw new Error("claude CLI exited 1");
  };
  await assert.rejects(haikuClassifier(ask)(batch, context), /exited 1/);
});

test("the prompt asks for a lowercase verb-first phrase of at most 80 characters with no file names or line numbers", async () => {
  const { ask, calls } = fakeAsk('{"filings":[]}');
  await haikuClassifier(ask)(batch, context);
  assert.match(calls[0].system, /lowercase verb-first phrase of at most 80 characters, with no file names or line numbers/);
});

const buckets = [
  { category: "testing", area: "server" as string | null, phrases: ["add a test for parse"], existing: ["write a regression test"] },
  { category: "types", area: null, phrases: ["stop using any"], existing: ["avoid any"] },
];

test("the matcher asks once with every bucket's new and existing phrases", async () => {
  const { ask, calls } = fakeAsk('{"matches":[]}');
  await haikuMatcher(ask)(buckets);
  assert.equal(calls.length, 1);
  const { system, prompt } = calls[0];
  assert.match(system, /JSON/);
  for (const text of ["testing", "server", "add a test for parse", "write a regression test", "types", "stop using any", "avoid any"]) assert.ok(prompt.includes(text), text);
});

test("the matcher keys answers by category, area and phrase, tolerates a fence, and passes the cost through", async () => {
  const matches = [
    { category: "testing", area: "server", phrase: "add a test for parse", match: "write a regression test" },
    { category: "types", area: null, phrase: "stop using any", match: null },
    { category: "types", area: null, match: "avoid any" },
  ];
  const { ask } = fakeAsk(`\`\`\`json\n${JSON.stringify({ matches })}\n\`\`\``, 0.0031);
  const result = await haikuMatcher(ask)(buckets);
  assert.deepEqual(result.matches, { "testing|server|add a test for parse": "write a regression test", "types||stop using any": null });
  assert.equal(result.costUsd, 0.0031);
});

test('the matcher treats the area string "null" or an empty area as no area', async () => {
  const matches = [
    { category: "types", area: "null", phrase: "stop using any", match: "avoid any" },
    { category: "types", area: "", phrase: "skip any", match: "avoid any" },
  ];
  const { ask } = fakeAsk(JSON.stringify({ matches }));
  const result = await haikuMatcher(ask)(buckets);
  assert.deepEqual(result.matches, { "types||stop using any": "avoid any", "types||skip any": "avoid any" });
});

test("a matcher reply that is not JSON throws an error that carries the billed cost", async () => {
  const { ask } = fakeAsk("no idea", 0.002);
  await assert.rejects(haikuMatcher(ask)(buckets), (error: Error & { costUsd?: number }) => /not valid JSON/.test(error.message) && error.costUsd === 0.002);
});
