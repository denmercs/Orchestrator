import nodeCrypto from "node:crypto";
import nodePath from "node:path";

type HistoryPorts = { platform: string; home: string; pid: number; fs: typeof import("node:fs") };
export type HistoryLimits = { lines: number; bytes: number; lockTries?: number };

// Self-contained CommonJS source text (no backticks, no dollar-brace): it is embedded in VERIFY_PROGRAM and loaded below.
// It uses the program's own `path` and `crypto`. testorch marks a test flaky from <checkout>/.test-orchestrator/history.jsonl,
// but Verify makes a fresh checkout every run, so the file is carried in a per-repo cache: seeded before the commands, saved after.
export const HISTORY_PROGRAM = String.raw`
const HISTORY_MAX_LINES = 200;
const HISTORY_MAX_BYTES = 16 * 1024 * 1024;
const HISTORY_LOCK_TRIES = 20;
const HISTORY_LOCK_WAIT_MS = 50;
const HISTORY_LOCK_STALE_MS = 30000;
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
// The file goes in through a temp name and a rename, so a write that fails part-way leaves no half-seeded history behind.
function seedHistory(ports, cacheDir, checkout) {
  var tmpFile = "";
  try {
    var dir = path.join(checkout, ".test-orchestrator");
    ports.fs.mkdirSync(dir, { recursive: true });
    // Ignored like testorch's own data dir, so the seeded file is never untracked and never changes testorch's code hash.
    ports.fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", "utf8");
    var lines = readHistoryLines(ports.fs, path.join(cacheDir, "history.jsonl"));
    if (lines.length === 0) return 0;
    tmpFile = path.join(dir, "history.jsonl." + ports.pid + ".tmp");
    ports.fs.writeFileSync(tmpFile, lines.join("\n") + "\n", "utf8");
    ports.fs.renameSync(tmpFile, path.join(dir, "history.jsonl"));
    return lines.length;
  } catch (e) {
    try { if (tmpFile) ports.fs.rmSync(tmpFile, { force: true }); } catch (e2) {}
    return 0;
  }
}
// A short exclusive lock next to the cache file: a run that cannot get it after a few tries gives up (it loses its history, as today).
// A lock older than HISTORY_LOCK_STALE_MS belongs to a run that died, and is taken over.
function takeHistoryLock(ports, lockFile, tries) {
  var wait = new Int32Array(new SharedArrayBuffer(4));
  for (var i = 0; i < tries; i++) {
    try {
      ports.fs.closeSync(ports.fs.openSync(lockFile, "wx"));
      return true;
    } catch (e) {
      try {
        if (Date.now() - ports.fs.statSync(lockFile).mtimeMs > HISTORY_LOCK_STALE_MS) { ports.fs.unlinkSync(lockFile); continue; }
      } catch (e2) {}
      Atomics.wait(wait, 0, 0, HISTORY_LOCK_WAIT_MS);
    }
  }
  return false;
}
// Appends the lines this run added (after the seeded ones) to a fresh read of the cache, capped, then renames into place,
// all under the lock, so runs that save at the same moment each keep their lines. Never throws.
function saveHistory(ports, cacheDir, checkout, seeded, limits) {
  var lockFile = path.join(cacheDir, "history.lock");
  var locked = false;
  try {
    var max = limits || { lines: HISTORY_MAX_LINES, bytes: HISTORY_MAX_BYTES };
    var added = readHistoryLines(ports.fs, path.join(checkout, ".test-orchestrator", "history.jsonl")).slice(seeded);
    if (added.length === 0) return;
    ports.fs.mkdirSync(cacheDir, { recursive: true });
    locked = takeHistoryLock(ports, lockFile, max.lockTries || HISTORY_LOCK_TRIES);
    if (!locked) return;
    var file = path.join(cacheDir, "history.jsonl");
    var all = readHistoryLines(ports.fs, file).concat(added).slice(-max.lines);
    var size = all.reduce(function (sum, line) { return sum + Buffer.byteLength(line) + 1; }, 0);
    while (all.length > 0 && size > max.bytes) size -= Buffer.byteLength(all.shift()) + 1;
    var tmpFile = file + "." + ports.pid + ".tmp";
    ports.fs.writeFileSync(tmpFile, all.length ? all.join("\n") + "\n" : "", "utf8");
    ports.fs.renameSync(tmpFile, file);
  } catch (e) {
  } finally {
    if (locked) { try { ports.fs.unlinkSync(lockFile); } catch (e3) {} }
  }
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
