// Scores how ready a repo is for agents, out of 100, from its HEAD commit only (never the working tree), so the
// same commit always gives the same score. No model, no network. Self-contained: worktree copies take one skill folder.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_EXT = "ts tsx js jsx mjs cjs py go rs java kt swift rb cs".split(" ");
const SKIP_DIRS = /(^|\/)(node_modules|dist|build|vendor)\//;
const MAX_LINES = 1000;

const parseJson = (text) => {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return null;
  }
};
// The same "usable test script" rule setup-orchestrator uses: npm's "no test specified" stub is not a test.
const hasTest = (scripts) => typeof scripts?.test === "string" && !/no test specified/.test(scripts.test);
const hasTarget = (makefile, names) => names.some((n) => new RegExp(`^${n}\\s*:(?!=)`, "m").test(makefile ?? ""));
const hasMcpServer = (repo) => [".mcp.json", ".cursor/mcp.json"].some((f) => parseJson(repo.read(f))?.mcpServers?.["test-orchestrator"]);

// One row per check: weight, one-line fix, and `run(repo)` -> pass boolean or { pass, detail }.
export const CHECKS = [
  { id: "agent-notes", label: "Agent notes", weight: 20, fix: "Add AGENTS.md (or CLAUDE.md) at the repo root: how to build, test and what to avoid.",
    run: (r) => r.has("AGENTS.md") || r.has("CLAUDE.md") },
  { id: "vocabulary", label: "Vocabulary index", weight: 10, fix: "Add CONTEXT.md, a short index of the names the code uses, or a Glossary section in README.md.",
    run: (r) => r.has("CONTEXT.md") || /^#+\s+(.*\b(vocabulary|glossary)\b.*|terms)\s*$/im.test(r.read("README.md") ?? "") },
  { id: "test-command", label: "Test command", weight: 20, fix: 'Add a real "test" script to package.json (or a Makefile test: target).',
    run: (r) => hasTest(parseJson(r.read("package.json"))?.scripts) || hasTarget(r.read("Makefile"), ["test"]) },
  { id: "typecheck-or-lint", label: "Typecheck or lint command", weight: 10, fix: 'Add a "typecheck" or "lint" script to package.json (or a Makefile target).',
    run: (r) => {
      const scripts = parseJson(r.read("package.json"))?.scripts;
      return Boolean(scripts?.typecheck || scripts?.lint) || hasTarget(r.read("Makefile"), ["typecheck", "lint"]);
    } },
  { id: "pipeline-verify", label: "Pipeline verify block", weight: 15, fix: 'Add .orchestrator/pipeline.json with a "verify" block (run setup-orchestrator).',
    run: (r) => parseJson(r.read(".orchestrator/pipeline.json"))?.verify != null },
  { id: "testorch", label: "testorch registered", weight: 5, fix: 'Register "test-orchestrator" under mcpServers in .mcp.json or .cursor/mcp.json (run setup-orchestrator).',
    run: hasMcpServer },
  { id: "ci-workflow", label: "CI workflow", weight: 10, fix: "Add a CI workflow, for example .github/workflows/ci.yml, that runs the tests.",
    run: (r) => r.has(".gitlab-ci.yml") || r.files.some((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)) },
  { id: "file-size", label: "Largest source file under 1,000 lines", weight: 10, fix: "Split the largest source file so every file stays under 1,000 lines.",
    run: (r) => {
      const big = r.largestSource();
      return big && big.lines >= MAX_LINES ? { pass: false, detail: `${big.path} has ${big.lines} lines` } : true;
    } },
];

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r;
}

// Reads the HEAD commit through git only: a file list, file contents, and per-file line counts.
function readHead(dir) {
  const files = git(dir, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout.split("\n").filter(Boolean);
  const set = new Set(files);
  return {
    files,
    has: (path) => set.has(path),
    read: (path) => (set.has(path) ? git(dir, ["show", `HEAD:${path}`]).stdout : null),
    largestSource() {
      const out = git(dir, ["-c", "core.quotePath=false", "grep", "--no-color", "-I", "-c", "", "HEAD", "--", ...SOURCE_EXT.map((e) => `*.${e}`)]).stdout;
      let best = null;
      for (const line of out.split("\n")) {
        const m = /^HEAD:(.+):(\d+)\r?$/.exec(line);
        if (!m || SKIP_DIRS.test(m[1]) || /\.min\.js$/.test(m[1])) continue;
        if (!best || Number(m[2]) > best.lines) best = { path: m[1], lines: Number(m[2]) };
      }
      return best;
    },
  };
}

export function scoreRepo(dir) {
  if (!existsSync(dir)) throw new Error(`not a git repository: ${dir} (no such folder)`);
  if (git(dir, ["rev-parse", "--git-dir"]).status !== 0) throw new Error(`not a git repository: ${dir}`);
  const head = git(dir, ["rev-parse", "--verify", "HEAD"]);
  const commit = head.status === 0 ? head.stdout.trim() : null;
  const repo = commit ? readHead(dir) : null;
  const checks = CHECKS.map(({ run, ...c }) => {
    const out = repo ? run(repo) : false;
    const { pass, detail } = typeof out === "object" ? out : { pass: out };
    return { ...c, pass, ...(detail ? { detail } : {}) };
  });
  return { commit, score: checks.reduce((n, c) => n + (c.pass ? c.weight : 0), 0), checks };
}

export function formatReport({ commit, score, checks }) {
  const lines = [`score ${score}/100 at ${commit ? commit.slice(0, 7) : "no commit"}`];
  for (const c of checks.filter((x) => !x.pass)) lines.push(`- ${c.label}${c.detail ? ` (${c.detail})` : ""}: ${c.fix}`);
  return lines.join("\n");
}

export function main(argv, out = console.log, err = console.error) {
  try {
    const json = argv.includes("--json");
    const result = scoreRepo(resolve(argv.find((a) => a !== "--json") ?? "."));
    out(json ? JSON.stringify(result, null, 2) : formatReport(result));
    return 0;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
