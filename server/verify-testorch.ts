export type TestorchGroup = { cause: string; tests: string[] };
export type TestorchResult = { flaky: string[]; groups: TestorchGroup[]; failed: number };
type FsLike = Pick<typeof import("node:fs"), "readFileSync" | "statSync">;

// Self-contained CommonJS source text (no backticks, no dollar-brace): it is embedded in VERIFY_PROGRAM and loaded below.
export const TESTORCH_PROGRAM = String.raw`
function isTestorchCommand(cmd) {
  return /\btestorch\b/.test(String(cmd));
}
function readTestorch(fs, checkout, startedMs) {
  try {
    var file = checkout + "/.test-orchestrator/last-summary.json";
    if (fs.statSync(file).mtimeMs < startedMs) return null;
    var s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!s || !Array.isArray(s.failures) || !Array.isArray(s.rootCauses)) return null;
    var byId = {};
    var label = function (f) { return f.file + " > " + f.name; };
    s.failures.forEach(function (f) { byId[f.id] = f; });
    var grouped = {};
    var groups = [];
    var anchors = {};
    s.rootCauses.forEach(function (rc) { if (byId[rc.failure]) anchors[rc.failure] = true; });
    s.rootCauses.forEach(function (rc) {
      var anchor = byId[rc.failure];
      if (!anchor) return;
      var tests = [label(anchor)];
      grouped[anchor.id] = true;
      (rc.links || []).forEach(function (l) {
        var f = byId[l.failure];
        if (f && !grouped[f.id] && !anchors[f.id]) { tests.push(label(f)); grouped[f.id] = true; }
      });
      groups.push({ cause: label(anchor), tests: tests });
    });
    s.failures.forEach(function (f) {
      if (!grouped[f.id]) groups.push({ cause: label(f), tests: [label(f)] });
    });
    var flaky = (s.flaky || []).map(function (t) { return t.testId; });
    return { flaky: flaky, groups: groups, failed: Number(s.failed) || 0 };
  } catch (e) {
    return null;
  }
}
`;

function loadTestorch(): { isTestorchCommand: (cmd: string) => boolean; readTestorch: (fs: FsLike, checkout: string, startedMs: number) => TestorchResult | null } {
  const mod = { exports: {} as never };
  new Function("module", `${TESTORCH_PROGRAM}\nmodule.exports = { isTestorchCommand, readTestorch };`)(mod);
  return mod.exports;
}

export const { isTestorchCommand, readTestorch } = loadTestorch();
