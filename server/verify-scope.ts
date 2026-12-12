import type { VerifyResult } from "../shared/verify";
import type { ScopeExplained } from "./plan-files";

// A lockfile is in scope when the manifest it belongs to (same folder) is planned.
export const LOCKFILES: Record<string, string> = {
  "package-lock.json": "package.json",
  "npm-shrinkwrap.json": "package.json",
  "yarn.lock": "package.json",
  "pnpm-lock.yaml": "package.json",
};

export const SCOPE_FIX_HINT = "Revert these, or list each under `## Scope changes` in .harness/state.md with a reason.";

export type ScopeResult = { outOfScope: string[]; explained: string[] };
export type ScopeCheckInput = { changed: string[]; planned: string[]; explained: ScopeExplained[]; lockfiles?: Record<string, string> };

// Self-contained CommonJS source text (no backticks, no dollar-brace): it is embedded in VERIFY_PROGRAM and loaded below.
// The default lockfile map is built in from LOCKFILES so there is one source of truth.
export const SCOPE_PROGRAM =
  "var DEFAULT_LOCKFILES = " + JSON.stringify(LOCKFILES) + ";\n" +
  String.raw`
function scopeNormalise(p) {
  var s = String(p).trim().split(String.fromCharCode(92)).join("/");
  while (s.indexOf("./") === 0) s = s.slice(2);
  return s;
}
function scopeSiblingBases(path) {
  var m = /^(.*?)\.(?:[A-Za-z0-9_-]+\.)?test\.(?:ts|tsx|js|mjs|cjs|mts)$/.exec(path);
  var g = /^(.*)\.test\.(?:ts|tsx|js|mjs|cjs|mts)$/.exec(path);
  var bases = [];
  if (m) bases.push(m[1]);
  if (g && bases.indexOf(g[1]) < 0) bases.push(g[1]);
  return bases;
}
function scopeCheck(input) {
  var lockfiles = input.lockfiles || DEFAULT_LOCKFILES;
  var planned = new Set((input.planned || []).map(scopeNormalise));
  var explainedSet = new Set((input.explained || []).map(function (e) { return scopeNormalise(e.path); }));
  var plannedList = Array.from(planned);
  var outOfScope = [];
  var explained = [];
  (input.changed || []).forEach(function (raw) {
    var path = scopeNormalise(raw);
    if (path === ".harness" || path.indexOf(".harness/") === 0) return;
    if (planned.has(path)) return;
    if (explainedSet.has(path)) { explained.push(path); return; }
    var slash = path.lastIndexOf("/");
    var dir = slash < 0 ? "" : path.slice(0, slash + 1);
    var manifest = Object.prototype.hasOwnProperty.call(lockfiles, path.slice(slash + 1)) ? lockfiles[path.slice(slash + 1)] : null;
    if (manifest && planned.has(dir + manifest)) return;
    var covered = scopeSiblingBases(path).some(function (base) {
      return plannedList.some(function (p) { return p.indexOf(base + ".") === 0 && p.indexOf("/", base.length) < 0; });
    });
    if (!covered) outOfScope.push(path);
  });
  return { outOfScope: outOfScope, explained: explained };
}
`;

function loadScopeCheck(): (input: ScopeCheckInput) => ScopeResult {
  const mod = { exports: {} as { scopeCheck: (input: ScopeCheckInput) => ScopeResult } };
  new Function("module", `${SCOPE_PROGRAM}\nmodule.exports = { scopeCheck };`)(mod);
  return mod.exports.scopeCheck;
}

export const scopeCheck = loadScopeCheck();

// The Verify reason for a path whose `## Scope changes` note did not parse (see verify-program).
export const UNREADABLE_NOTE = /a note for (.+?) under Scope changes couldn't be read/;

// Appends the fix hint to a scope failure only.
export function scopeReasonForAgent(result: Pick<VerifyResult, "reason">): string {
  const reason = result.reason ?? "";
  return reason.startsWith("changed files outside its plan:") || UNREADABLE_NOTE.test(reason) ? `${reason} ${SCOPE_FIX_HINT}` : reason;
}
