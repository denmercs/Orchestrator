import nodeCrypto from "node:crypto";
import nodePath from "node:path";

type HistoryPorts = { platform: string; home: string; pid: number; fs: typeof import("node:fs") };
export type HistoryLimits = { lines: number; bytes: number };

// Self-contained CommonJS source text (no backticks, no dollar-brace): it is embedded in VERIFY_PROGRAM and loaded below.
// It uses the program's own `path` and `crypto`. testorch marks a test flaky from <checkout>/.test-orchestrator/history.jsonl,
// but Verify makes a fresh checkout every run, so the file is carried in a per-repo cache: seeded before the commands, saved after.
export const HISTORY_PROGRAM = String.raw`
const HISTORY_MAX_LINES = 200;
const HISTORY_MAX_BYTES = 16 * 1024 * 1024;
function historyLines(text) {
  return String(text || "").split("\n").filter(function (line) { return line.trim(); });
}
function readHistoryLines(fs, file) {
  try { return historyLines(fs.readFileSync(file, "utf8")); } catch (e) { return []; }
}
// One folder per repo: every worktree and spelling of one repo path shares one history.
function historyCacheDir(ports, repoKey) {
  var key = path.resolve(String(repoKey));
  if (ports.platform === "win32") key = key.toLowerCase();
  return path.join(ports.home, ".orchestrator", "verify-testorch", crypto.createHash("sha256").update(key).digest("hex").slice(0, 16));
}
// Copies the cached history into the checkout. Returns how many lines it seeded; never throws.
function seedHistory(ports, cacheDir, checkout) {
  try {
    var dir = path.join(checkout, ".test-orchestrator");
    ports.fs.mkdirSync(dir, { recursive: true });
    // Ignored like testorch's own data dir, so the seeded file is never untracked and never changes testorch's code hash.
    ports.fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", "utf8");
    var lines = readHistoryLines(ports.fs, path.join(cacheDir, "history.jsonl"));
    if (lines.length === 0) return 0;
    ports.fs.writeFileSync(path.join(dir, "history.jsonl"), lines.join("\n") + "\n", "utf8");
    return lines.length;
  } catch (e) {
    return 0;
  }
}
// Appends the lines this run added (after the seeded ones) to a fresh read of the cache, capped, then renames into place.
// Appending rather than overwriting keeps a parallel run's lines. Never throws.
function saveHistory(ports, cacheDir, checkout, seeded, limits) {
  try {
    var max = limits || { lines: HISTORY_MAX_LINES, bytes: HISTORY_MAX_BYTES };
    var added = readHistoryLines(ports.fs, path.join(checkout, ".test-orchestrator", "history.jsonl")).slice(seeded);
    if (added.length === 0) return;
    var file = path.join(cacheDir, "history.jsonl");
    var all = readHistoryLines(ports.fs, file).concat(added).slice(-max.lines);
    var size = all.reduce(function (sum, line) { return sum + Buffer.byteLength(line) + 1; }, 0);
    while (all.length > 0 && size > max.bytes) size -= Buffer.byteLength(all.shift()) + 1;
    ports.fs.mkdirSync(cacheDir, { recursive: true });
    var tmpFile = file + "." + ports.pid + ".tmp";
    ports.fs.writeFileSync(tmpFile, all.length ? all.join("\n") + "\n" : "", "utf8");
    ports.fs.renameSync(tmpFile, file);
  } catch (e) {}
}
`;

type HistoryFns = {
  historyCacheDir(ports: HistoryPorts, repoKey: string): string;
  seedHistory(ports: HistoryPorts, cacheDir: string, checkout: string): number;
  saveHistory(ports: HistoryPorts, cacheDir: string, checkout: string, seeded: number, limits?: HistoryLimits): void;
};

function loadHistory(): HistoryFns {
  return new Function("path", "crypto", `${HISTORY_PROGRAM}\nreturn { historyCacheDir, seedHistory, saveHistory };`)(nodePath, nodeCrypto);
}

export const { historyCacheDir, seedHistory, saveHistory } = loadHistory();
