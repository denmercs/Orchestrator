// labelFindings and labelDedupe tick checklist lines; main labels a run folder; verdict parsers read the result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { labelFindings, labelDedupe, main } from "./label.mjs";
import { parseLabels, parseDedupeLabels } from "./verdict.mjs";

const em = "\u2014";

const base = () =>
  [
    "# New findings",
    "",
    `- [ ] yes / no ${em} a/S1 r1 facts: valid finding`,
    `- [ ] yes / no ${em} a/S1 r2 facts: invalid finding`,
    `- [ ] yes / no ${em} a/S1 r3 none: junk reply`,
    `- [x] yes ${em} a/S1 r4 facts: already labelled`,
    "",
  ].join("\n");

test("labelFindings: valid/invalid/junk, skips ticked lines, frontmatter once, parseLabels", async () => {
  const calls = [];
  const replies = ['{"valid":true}', '{"valid":false}', "not json"];
  let i = 0;
  const ask = async (system, prompt) => {
    calls.push({ system, prompt });
    return { text: replies[i++], costUsd: 0.001 };
  };
  const context = { title: "Story title", body: "Story body", findings: ["old"], diff: "+patch" };
  const { text } = await labelFindings(base(), { ask, context, costCap: 3 });

  assert.equal(calls.length, 3, "already-ticked line is not sent again");
  assert.ok(calls.every((c) => c.prompt.includes("Story title") && c.prompt.includes("+patch")));
  assert.ok(text.startsWith(`---\nlabeled_by: model\n---\n`));
  assert.match(text, new RegExp(`- \\[x\\] yes ${em} a/S1 r1 facts: valid finding`));
  assert.match(text, new RegExp(`- \\[x\\] no ${em} a/S1 r2 facts: invalid finding`));
  assert.match(text, new RegExp(`- \\[ \\] yes / no ${em} a/S1 r3 none: junk reply`));
  assert.match(text, new RegExp(`- \\[x\\] yes ${em} a/S1 r4 facts: already labelled`));

  assert.deepEqual(parseLabels(text), {
    "a|S1|1|facts|valid finding": "yes",
    "a|S1|2|facts|invalid finding": "no",
    "a|S1|4|facts|already labelled": "yes",
  });
});

test("labelFindings: does not duplicate frontmatter; a second pass asks only for new lines", async () => {
  const asked = [];
  const ask = async (_system, prompt) => {
    asked.push(prompt);
    return { text: '{"valid":true}', costUsd: 0.001 };
  };
  const once = await labelFindings(base(), { ask, context: {}, costCap: 3 });
  assert.equal((once.text.match(/^---\nlabeled_by: model\n---\n/gm) ?? []).length, 1);

  const extra = `${once.text}- [ ] yes / no ${em} b/S2 r1 facts: one more\n`;
  const twice = await labelFindings(extra, { ask, context: {}, costCap: 3 });
  assert.equal(asked.length, 4, "first pass 3 + second pass 1");
  assert.match(twice.text, new RegExp(`- \\[x\\] yes ${em} b/S2 r1 facts: one more`));
});

test("labelFindings: stops labelling when the cost cap would be exceeded", async () => {
  const ask = async () => ({ text: '{"valid":true}', costUsd: 0.001 });
  const three = [
    `- [ ] yes / no ${em} a/S1 r1 facts: one`,
    `- [ ] yes / no ${em} a/S1 r2 facts: two`,
    `- [ ] yes / no ${em} a/S1 r3 facts: three`,
  ].join("\n");
  const { text, stopped } = await labelFindings(three, { ask, context: {}, costCap: 0.0025 });
  assert.equal(stopped, "cap");
  assert.match(text, /- \[x\] yes/);
  assert.equal((text.match(/- \[x\] yes/g) ?? []).length, 2);
  assert.match(text, /- \[ \] yes \/ no.*three/);
});

const dedupeBase = () =>
  [
    "# Dedupe sample",
    "",
    `- [ ] yes / no ${em} corrections/testing/dup: same bug | same issue`,
    `- [ ] yes / no ${em} corrections/types/distinct: alpha | beta`,
    `- [ ] yes / no ${em} corrections/testing/junk: x | y`,
    `- [x] yes ${em} corrections/testing/done: already labelled`,
    "",
  ].join("\n");

test("labelDedupe: duplicate/not/junk, skips ticked lines, frontmatter once, parseDedupeLabels", async () => {
  const calls = [];
  const replies = ['{"duplicate":true}', '{"duplicate":false}', "not json"];
  let i = 0;
  const ask = async (system, prompt) => {
    calls.push({ system, prompt });
    return { text: replies[i++], costUsd: 0.002 };
  };
  const { text } = await labelDedupe(dedupeBase(), { ask, costCap: 3 });

  assert.equal(calls.length, 3, "already-ticked line is not sent again");
  assert.match(calls[0].prompt, /corrections\/testing\/dup/);
  assert.match(calls[1].prompt, /corrections\/types\/distinct/);
  assert.ok(text.startsWith(`---\nlabeled_by: model\n---\n`));
  assert.match(text, new RegExp(`- \\[x\\] yes ${em} corrections/testing/dup: same bug \\| same issue`));
  assert.match(text, new RegExp(`- \\[x\\] no ${em} corrections/types/distinct: alpha \\| beta`));
  assert.match(text, new RegExp(`- \\[ \\] yes / no ${em} corrections/testing/junk: x \\| y`));
  assert.deepEqual(parseDedupeLabels(text), {
    "corrections/testing/dup": "yes",
    "corrections/types/distinct": "no",
    "corrections/testing/done": "yes",
  });
});

test("main: labels new-findings and dedupe-sample using corpus context and prints total cost", async () => {
  const repo = mkdtempSync(join(tmpdir(), "label-main-"));
  const run = join(repo, ".harness", "replay", "run");
  const replay = join(repo, ".harness", "replay");
  mkdirSync(run, { recursive: true });
  const corpusRow = {
    initiative: "i",
    story: "S1",
    title: "Corpus title",
    body: "Story body text",
    round: 1,
    kind: "failed",
    commit: "c1",
    base: "b0",
    findings: ["recorded one"],
  };
  writeFileSync(join(replay, "corpus.jsonl"), `${JSON.stringify(corpusRow)}\n`);
  writeFileSync(
    join(run, "new-findings.md"),
    [`- [ ] yes / no ${em} i/S1 r1 facts: fresh finding`, ""].join("\n"),
  );
  writeFileSync(
    join(run, "dedupe-sample.md"),
    [`- [ ] yes / no ${em} corrections/testing/flaky: ev a | ev b`, ""].join("\n"),
  );

  const logs = [];
  const asks = [];
  const ask = async (system, prompt) => {
    asks.push({ system, prompt });
    if (prompt.includes("Finding:")) return { text: '{"valid":true}', costUsd: 0.01 };
    return { text: '{"duplicate":false}', costUsd: 0.02 };
  };
  await main(["--root", repo], {
    ask,
    log: (line) => logs.push(line),
    gitDiff: () => "+diff line\n",
  });

  const findings = readFileSync(join(run, "new-findings.md"), "utf8");
  const dedupe = readFileSync(join(run, "dedupe-sample.md"), "utf8");
  assert.match(findings, /labeled_by: model/);
  assert.match(findings, /- \[x\] yes.*fresh finding/);
  assert.match(dedupe, /- \[x\] no.*corrections\/testing\/flaky/);
  const findingAsk = asks.find((a) => a.prompt.includes("Finding:"));
  assert.ok(findingAsk?.prompt.includes("Corpus title"));
  assert.ok(findingAsk?.prompt.includes("recorded one"));
  assert.ok(findingAsk?.prompt.includes("+diff line"));
  assert.deepEqual(logs, ["label cost $0.0300"]);
});
test("labelFindings and labelDedupe: a fenced JSON answer followed by prose still counts", async () => {
  const fenced = (v) => `\`\`\`json\n${v}\n\`\`\`\n\nThe finding is explained here.`;
  const f = await labelFindings(base(), { ask: async () => ({ text: fenced('{"valid": true}'), costUsd: 0 }), context: {} });
  assert.match(f.text, new RegExp(`- \\[x\\] yes ${em} a/S1 r2 facts`));
  const d = await labelDedupe(`- [ ] yes / no ${em} c1 | c2`, { ask: async () => ({ text: fenced('{"duplicate": false}'), costUsd: 0 }) });
  assert.match(d.text, new RegExp(`- \\[x\\] no ${em} c1`));
});
