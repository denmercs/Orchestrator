import { NOT_SOURCE, TEST_FILE_RULES } from "./net-lines";

export type RefactorCheckInput = {
  checks?: string[];
  // `git diff --numstat` text for the story's diff.
  numstat: string;
  // Test-file path -> assertion-bearing lines removed from it (only files that existed at the merge base).
  removed: Record<string, string[]>;
  // Test-file path -> assertion-bearing lines added to it.
  added: Record<string, string[]>;
};
export type RefactorResult = { ok: boolean; reason: string | null };

// Self-contained CommonJS source text (no backticks, no dollar-brace): it is embedded in VERIFY_PROGRAM and loaded below.
// The not-source and test-file rules are built in from net-lines so there is one source of truth.
export const REFACTOR_PROGRAM =
  "var NOT_SOURCE = " + JSON.stringify(NOT_SOURCE.map((pattern) => pattern.source)) + ".map(function (s) { return new RegExp(s); });\n" +
  "var TEST_FILE_RULES = " + JSON.stringify(TEST_FILE_RULES.map((pattern) => pattern.source)) + ".map(function (s) { return new RegExp(s); });\n" +
  String.raw`
var ASSERTION = /\b(?:expect|assert[A-Za-z0-9_]*)\(|\bassert\.[A-Za-z0-9_]+\(/;
function isTestFile(path) { return TEST_FILE_RULES.some(function (re) { return re.test(path); }); }
// Assertion-bearing lines per test file from git diff -U0 text. A removed line counts only in a file that existed before
// (its --- header is not /dev/null); a deleted file is named by its old path.
function assertionLines(diffText) {
  var removed = {};
  var added = {};
  var oldFile = null;
  var newFile = null;
  var inHeader = false;
  String(diffText || "").split("\n").forEach(function (row) {
    if (row.indexOf("diff --git ") === 0) { inHeader = true; oldFile = null; newFile = null; return; }
    if (inHeader) {
      if (row.indexOf("--- ") === 0) oldFile = row === "--- /dev/null" ? null : row.slice(6).replace(/\t$/, "");
      else if (row.indexOf("+++ ") === 0) newFile = row === "+++ /dev/null" ? null : row.slice(6).replace(/\t$/, "");
      else if (row.indexOf("@@") === 0) inHeader = false;
      if (inHeader) return;
    }
    var file = newFile || oldFile;
    if (!file || !isTestFile(file) || (row[0] !== "+" && row[0] !== "-")) return;
    var text = row.slice(1);
    if (!ASSERTION.test(text)) return;
    if (row[0] === "+") (added[file] = added[file] || []).push(text);
    else if (oldFile) (removed[oldFile] = removed[oldFile] || []).push(text);
  });
  return { removed: removed, added: added };
}
function refactorCheck(input) {
  var checks = input.checks || [];
  var reasons = [];
  if (checks.indexOf("no-growth") >= 0) {
    var net = 0;
    String(input.numstat || "").split("\n").forEach(function (row) {
      var cols = row.split("\t");
      if (!/^\d+$/.test(cols[0] || "") || !/^\d+$/.test(cols[1] || "")) return;
      var path = cols.slice(2).join("\t");
      if (!NOT_SOURCE.some(function (re) { return re.test(path); })) net += Number(cols[0]) - Number(cols[1]);
    });
    if (net > 0) reasons.push("refactor grew net source lines by " + net);
  }
  if (checks.indexOf("tests-pinned") >= 0) {
    var added = new Set();
    Object.keys(input.added || {}).forEach(function (file) {
      input.added[file].forEach(function (line) { added.add(line.trim()); });
    });
    var changed = Object.keys(input.removed || {}).filter(function (file) {
      return input.removed[file].some(function (line) { return ASSERTION.test(line) && !added.has(line.trim()); });
    });
    if (changed.length) reasons.push("refactor changed existing test assertions: " + changed.join(", "));
  }
  return { ok: reasons.length === 0, reason: reasons.length ? reasons.join("; ") : null };
}
`;

function loadRefactorCheck(): (input: RefactorCheckInput) => RefactorResult {
  const mod = { exports: {} as { refactorCheck: (input: RefactorCheckInput) => RefactorResult } };
  new Function("module", `${REFACTOR_PROGRAM}\nmodule.exports = { refactorCheck };`)(mod);
  return mod.exports.refactorCheck;
}

export const refactorCheck = loadRefactorCheck();
