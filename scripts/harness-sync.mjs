// Stores a repo's .harness state in a PRIVATE git repo, so work can finish on another device:
//   node scripts/harness-sync.mjs sync|push|pull [--remote URL] [--project P] [--harness D] [--force] [--log FILE]
//
// .harness stays out of the project's own git (it holds plans, factory seats and notes that must not go public).
// Only initiatives/, factory/ and memory/ travel; replay/ is large and regenerable, so it stays local.
//
// Each device remembers the remote commit and the content hash it last synced (.harness/.sync-base).
//   sync  pulls, merges and pushes in one step, and never stops on a conflict. Against the last synced commit's
//         tree, per file: a change on one side wins; a change on both sides is merged line by line (git
//         merge-file); a true conflict goes to the newer side (local mtime against the remote commit time) and
//         the losing copy is kept in the state repo under <project>/.conflicts/<time>/<path>. Deleted on one side
//         and edited on the other keeps the edit. A push that loses a race retries the whole sync (up to 3 times).
//         Local files are written after the push lands, each through a temp file and a rename, because the
//         running loop reads them.
//   push  refuses when the remote moved on; pull refuses when local has unpushed changes; --force overrides either.
//
// One sync at a time per .harness: a lock file (.harness/.sync.lock, stale after 10 minutes) guards every mode.
// A run that finds the lock held does nothing and exits with code 75.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const INCLUDE = ["initiatives", "factory", "memory"];
const BASE_FILE = ".sync-base";
const META_FILE = ".sync.json";
export const LOCK_FILE = ".sync.lock";
export const LOCK_STALE_MS = 10 * 60_000;
export const MAX_RETRIES = 3;
export const BUSY_EXIT_CODE = 75;
export const CONFLICTS_DIR = ".conflicts";
const TMP_SUFFIX = ".harness-sync.tmp";
const PENDING_REF = "refs/harness-sync/pending";
const BRANCH = "main";
const DEFAULT_REMOTE = "https://github.com/denmercs/orchestrator-state.git";
const MAX_BUFFER = 512 * 1024 * 1024;

export function parseArgs(argv) {
  const opts = { mode: undefined, force: false, remote: process.env.HARNESS_STATE_REMOTE ?? DEFAULT_REMOTE, project: undefined, harness: undefined, log: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "push" || arg === "pull" || arg === "sync") opts.mode = arg;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--remote" || arg === "--project" || arg === "--harness" || arg === "--log") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.mode) throw new Error("say sync, push or pull");
  return opts;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_BUFFER }).trim();
}

function gitRaw(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: MAX_BUFFER });
}

const isTemp = (name) => name.endsWith(TMP_SUFFIX);

function files(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (!isTemp(name)) out.push(path);
    }
  };
  for (const folder of INCLUDE) if (existsSync(join(root, folder))) walk(join(root, folder));
  return out.map((path) => path.slice(root.length + 1));
}

export function hashTree(root) {
  const hash = createHash("sha256");
  for (const rel of files(root)) hash.update(rel).update("\0").update(readFileSync(join(root, rel))).update("\0");
  return hash.digest("hex");
}

// The hash hashTree gives, from POSIX paths -> contents, taken in the order files() walks them.
export function hashEntries(entries) {
  const order = (rel) => INCLUDE.indexOf(rel.split("/")[0]);
  const rels = [...entries.keys()].sort((a, b) => {
    if (order(a) !== order(b)) return order(a) - order(b);
    const x = a.split("/"), y = b.split("/");
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return x.length - y.length;
  });
  const hash = createHash("sha256");
  for (const rel of rels) hash.update(rel.split("/").join(sep)).update("\0").update(entries.get(rel)).update("\0");
  return hash.digest("hex");
}

function replaceTree(from, to) {
  for (const folder of INCLUDE) {
    rmSync(join(to, folder), { recursive: true, force: true });
    if (existsSync(join(from, folder))) cpSync(join(from, folder), join(to, folder), { recursive: true });
  }
}

function readBase(harness) {
  try {
    return JSON.parse(readFileSync(join(harness, BASE_FILE), "utf8"));
  } catch {
    return {};
  }
}

function writeBase(harness, commit, hash = hashTree(harness)) {
  writeFileSync(join(harness, BASE_FILE), `${JSON.stringify({ commit, hash })}\n`);
}

// A project's folder in the remote is its origin repo name, so every worktree of one repo shares one stored state.
export function projectName(cwd) {
  try {
    return basename(git(cwd, "remote", "get-url", "origin")).replace(/\.git$/, "");
  } catch {
    return basename(cwd);
  }
}

function defaultIsPrivate(remote) {
  const match = /github\.com[/:]([^/]+\/[^/.]+)/.exec(remote);
  if (!match) return true;
  return execFileSync("gh", ["repo", "view", match[1], "--json", "isPrivate", "--jq", ".isPrivate"], { encoding: "utf8" }).trim() === "true";
}

// An existing clone follows the remote it is asked for, not the one it was first cloned from.
function pointAtRemote(cloneDir, remote) {
  if (git(cloneDir, "remote", "get-url", "origin") !== remote) git(cloneDir, "remote", "set-url", "origin", remote);
}

function openClone(cloneDir, remote) {
  if (!existsSync(join(cloneDir, ".git"))) {
    mkdirSync(cloneDir, { recursive: true });
    execFileSync("git", ["clone", "--quiet", remote, cloneDir], { stdio: "pipe" });
  }
  pointAtRemote(cloneDir, remote);
  git(cloneDir, "fetch", "--quiet", "origin");
  const hasRemoteBranch = git(cloneDir, "branch", "-r", "--list", `origin/${BRANCH}`) !== "";
  if (hasRemoteBranch) git(cloneDir, "checkout", "--quiet", "-B", BRANCH, `origin/${BRANCH}`);
  else git(cloneDir, "checkout", "--quiet", "-B", BRANCH);
  return hasRemoteBranch ? git(cloneDir, "rev-parse", "HEAD") : "";
}

// sync reads and writes the clone through git objects only, never its working tree (core.autocrlf would rewrite it).
function fetchRemote(cloneDir, remote) {
  if (!existsSync(join(cloneDir, ".git"))) {
    mkdirSync(cloneDir, { recursive: true });
    execFileSync("git", ["clone", "--quiet", "--no-checkout", remote, cloneDir], { stdio: "pipe" });
  }
  pointAtRemote(cloneDir, remote);
  git(cloneDir, "fetch", "--prune", "--quiet", "origin");
  try {
    return git(cloneDir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${BRANCH}`);
  } catch {
    return "";
  }
}

// ---- Locking ----

export class SyncBusyError extends Error {}

// Takes .harness/.sync.lock, or throws SyncBusyError while another live sync holds it. A lock older than staleMs
// was left by a run that died, and is taken over. Returns the release function.
export function acquireLock(harness, { staleMs = LOCK_STALE_MS, now = Date.now } = {}) {
  mkdirSync(harness, { recursive: true });
  const file = join(harness, LOCK_FILE);
  const token = `${hostname()}:${process.pid}:${now()}:${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(file, `${JSON.stringify({ token, at: new Date(now()).toISOString() })}\n`, { flag: "wx" });
      return () => {
        try {
          if (JSON.parse(readFileSync(file, "utf8")).token === token) rmSync(file, { force: true });
        } catch {
          // Already gone, or taken over after going stale: not ours to remove.
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let age;
      try {
        age = now() - statSync(file).mtimeMs;
      } catch {
        continue; // Released between the two calls: try again.
      }
      if (age < staleMs) throw new SyncBusyError(`another harness sync is running (${file}); try again later`);
      rmSync(file, { force: true });
    }
  }
  throw new SyncBusyError(`could not take ${file}`);
}

// ---- Content helpers ----

const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

// Text is compared and stored with LF endings, as git stores it, so a CRLF checkout doesn't look like a change.
function normalize(buf) {
  if (buf.includes(0) || !buf.includes("\r\n")) return buf;
  return Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}

function readOne(harness, rel) {
  const path = join(harness, ...rel.split("/"));
  try {
    const buf = normalize(readFileSync(path));
    return { buf, sha: blobSha(buf), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return undefined;
  }
}

function readLocal(harness) {
  const out = new Map();
  for (const rel of files(harness).map((path) => path.split(sep).join("/"))) {
    const entry = readOne(harness, rel);
    if (entry) out.set(rel, entry);
  }
  return out;
}

// The INCLUDE files stored for `project` at `commit`: POSIX path under the project folder -> blob sha.
function lsTree(cloneDir, commit, project) {
  const out = new Map();
  if (!commit) return out;
  const raw = gitRaw(cloneDir, ["ls-tree", "-r", "-z", commit, "--", `${project}/`]).toString("utf8");
  for (const line of raw.split("\0")) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(line);
    if (!match) continue;
    const rel = match[2].slice(project.length + 1);
    if (INCLUDE.includes(rel.split("/")[0]) && !isTemp(rel)) out.set(rel, match[1]);
  }
  return out;
}

// The last synced commit is a usable base only while it is in the remote's history. A remote that was reset or
// replaced has no common base with this device, so nothing local reads as "deleted on the remote".
function isAncestor(cloneDir, commit, head) {
  if (!commit || !head) return false;
  try {
    git(cloneDir, "merge-base", "--is-ancestor", commit, head);
    return true;
  } catch {
    return false;
  }
}

function readBlobs(cloneDir, shas) {
  const out = new Map();
  const want = [...new Set(shas)];
  if (want.length === 0) return out;
  const raw = gitRaw(cloneDir, ["cat-file", "--batch"], `${want.join("\n")}\n`);
  let pos = 0;
  while (pos < raw.length) {
    const end = raw.indexOf(10, pos);
    const [sha, type, size] = raw.subarray(pos, end).toString("utf8").split(" ");
    if (type === "missing") throw new Error(`blob ${sha} is missing from the state clone`);
    const length = Number(size);
    out.set(sha, raw.subarray(end + 1, end + 1 + length));
    pos = end + 1 + length + 1;
  }
  return out;
}

// A line-level three-way merge. Clean returns the merged bytes; a conflict (or binary content) returns null.
export function mergeFile(local, base, remote) {
  if (local.includes(0) || base.includes(0) || remote.includes(0)) return null;
  const dir = mkdtempSync(join(tmpdir(), "harness-merge-"));
  try {
    const paths = ["local", "base", "remote"].map((name) => join(dir, name));
    writeFileSync(paths[0], local);
    writeFileSync(paths[1], base);
    writeFileSync(paths[2], remote);
    try {
      return execFileSync("git", ["merge-file", "-p", "-L", "local", "-L", "base", "-L", "remote", ...paths], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_BUFFER });
    } catch {
      return null; // An exit code above 0 is the conflict count; anything else is an error. Either way, not clean.
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- Atomic local writes ----

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function atomicWrite(path, buf) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}${TMP_SUFFIX}`);
  writeFileSync(tmp, buf);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (error) {
      // Windows refuses the rename while another process has the file open; wait a moment and try again.
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
        rmSync(tmp, { force: true });
        throw error;
      }
      sleep(50 * (attempt + 1));
    }
  }
  rmSync(tmp, { force: true });
  writeFileSync(path, buf);
}

// Deletes one file and any folders it leaves empty, up to (not including) its INCLUDE folder.
function removeLocal(harness, rel) {
  const parts = rel.split("/");
  rmSync(join(harness, ...parts), { force: true });
  for (let depth = parts.length - 1; depth > 1; depth--) {
    const dir = join(harness, ...parts.slice(0, depth));
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

// ---- The three-way plan ----

// Decides each file from the base tree, the local files and the remote tree (base and remote: POSIX path -> blob sha;
// local: POSIX path -> { buf, sha, mtimeMs }).
//   final:        path -> { sha, buf } both sides hold after the sync (absent = deleted)
//   localWrites:  path -> bytes (null deletes) to apply locally
//   remoteWrites: path -> bytes (null deletes) to commit
//   conflicts:    true conflicts, with the side that won and the bytes that lost
export function planMerge({ base, local, remote, blob, merge = mergeFile, remoteTime }) {
  const localWrites = new Map(), remoteWrites = new Map(), final = new Map(), conflicts = [], merged = [];
  const paths = [...new Set([...base.keys(), ...local.keys(), ...remote.keys()])].sort();
  for (const rel of paths) {
    const b = base.get(rel), l = local.get(rel)?.sha, r = remote.get(rel);
    const mine = () => ({ sha: l, buf: local.get(rel).buf });
    const theirs = () => ({ sha: r, buf: blob(r) });
    let result; // { sha, buf }, or null when deleted
    if (l === r) result = l ? mine() : null;
    else if (l === b) result = r ? theirs() : null;
    else if (r === b) result = l ? mine() : null;
    else if (!l || !r) result = l ? mine() : theirs(); // Deleted on one side, edited on the other: keep the edit.
    else {
      const ours = mine(), other = theirs();
      const clean = merge(ours.buf, b ? blob(b) : Buffer.alloc(0), other.buf);
      if (clean) {
        result = { sha: blobSha(clean), buf: clean };
        merged.push(rel);
      } else {
        const localWins = local.get(rel).mtimeMs >= remoteTime(rel);
        result = localWins ? ours : other;
        conflicts.push({ rel, winner: localWins ? "local" : "remote", loser: localWins ? other.buf : ours.buf });
      }
    }
    if (result) final.set(rel, result);
    if (result?.sha !== l) localWrites.set(rel, result ? result.buf : null);
    if (result?.sha !== r) remoteWrites.set(rel, result ? result.buf : null);
  }
  return { final, localWrites, remoteWrites, conflicts, merged };
}

// ---- Committing without a working tree ----

function fastImportPath(path) {
  if (/[\n"]/.test(path)) throw new Error(`cannot store a path with a quote or newline: ${path}`);
  return path;
}

function commitChanges(cloneDir, { parent, message, at, changes }) {
  const chunks = [];
  const text = (value) => chunks.push(Buffer.from(value, "utf8"));
  const data = (buf) => {
    text(`data ${buf.length}\n`);
    chunks.push(buf);
    text("\n");
  };
  text(`commit ${PENDING_REF}\n`);
  text(`committer harness-sync <harness-sync@localhost> ${Math.floor(at / 1000)} +0000\n`);
  data(Buffer.from(message, "utf8"));
  if (parent) text(`from ${parent}\n`);
  for (const [path, buf] of changes) {
    if (buf === null) text(`D ${fastImportPath(path)}\n`);
    else {
      text(`M 100644 inline ${fastImportPath(path)}\n`);
      data(buf);
    }
  }
  text("\n");
  gitRaw(cloneDir, ["fast-import", "--quiet", "--force"], Buffer.concat(chunks));
  return git(cloneDir, "rev-parse", PENDING_REF);
}

function lastChange(cloneDir, head, path) {
  try {
    return Number(git(cloneDir, "log", "-1", "--format=%ct", head, "--", path)) * 1000 || 0;
  } catch {
    return 0;
  }
}

function syncMerge(opts, { log, now, device, beforePush }) {
  const { harness, project, cloneDir } = opts;
  for (let attempt = 0; ; attempt++) {
    const remoteHead = fetchRemote(cloneDir, opts.remote);
    const base = readBase(harness);
    const baseCommit = isAncestor(cloneDir, base.commit, remoteHead) ? base.commit : "";
    if (base.commit && !baseCommit) log(`last synced commit ${base.commit.slice(0, 7)} is not in the state repo's history; merging with no common base`);

    const local = readLocal(harness);
    const remote = lsTree(cloneDir, remoteHead, project);
    const baseTree = lsTree(cloneDir, baseCommit, project);
    // Every blob the plan may read, in one batch: remote files that differ from local, and their base copies.
    const blobs = readBlobs(cloneDir, [
      ...[...remote].filter(([rel, sha]) => local.get(rel)?.sha !== sha).map(([, sha]) => sha),
      ...[...baseTree].filter(([rel, sha]) => local.get(rel)?.sha !== sha && remote.get(rel) !== sha).map(([, sha]) => sha),
    ]);
    const blob = (sha) => blobs.get(sha) ?? readBlobs(cloneDir, [sha]).get(sha);

    const plan = planMerge({ base: baseTree, local, remote, blob, remoteTime: (rel) => lastChange(cloneDir, remoteHead, `${project}/${rel}`) });
    let head = remoteHead;
    // A conflict won by the remote changes nothing there but still commits, to keep the losing local copy.
    if (plan.remoteWrites.size > 0 || plan.conflicts.length > 0) {
      const at = now();
      const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
      const changes = new Map([...plan.remoteWrites].map(([rel, buf]) => [`${project}/${rel}`, buf]));
      for (const conflict of plan.conflicts) changes.set(`${project}/${CONFLICTS_DIR}/${stamp}/${conflict.rel}`, conflict.loser);
      changes.set(`${project}/${META_FILE}`, Buffer.from(`${JSON.stringify({ device, at: new Date(at).toISOString() }, null, 2)}\n`));
      const how = plan.merged.length + plan.conflicts.length > 0 ? ` (merged ${plan.merged.length}, conflicts ${plan.conflicts.length})` : "";
      head = commitChanges(cloneDir, { parent: remoteHead, message: `Sync ${project} .harness from ${device}${how}`, at, changes });
      beforePush?.(attempt);
      try {
        git(cloneDir, "push", "--quiet", "origin", `${head}:refs/heads/${BRANCH}`);
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw new Error(`push failed after ${MAX_RETRIES} retries: ${error.stderr?.toString().trim() || error.message}`);
        log(`the remote moved during the sync; retrying (${attempt + 1}/${MAX_RETRIES})`);
        continue;
      }
    }

    // The push landed: bring local up to the result. A file the loop changed since it was read is merged again,
    // with what it held then as the base; if that conflicts, the newer local edit stays and the next sync sends it.
    let kept = 0;
    for (const [rel, buf] of plan.localWrites) {
      const before = local.get(rel);
      const current = readOne(harness, rel);
      let target = buf;
      if (current?.sha !== before?.sha) {
        const again = current && before && buf ? mergeFile(current.buf, before.buf, buf) : null;
        if (!again) {
          kept++;
          continue;
        }
        target = again;
      }
      if (target === null) removeLocal(harness, rel);
      else atomicWrite(join(harness, ...rel.split("/")), target);
    }
    writeBase(harness, head, hashEntries(new Map([...plan.final].map(([rel, entry]) => [rel, entry.buf]))));

    const parts = [];
    if (plan.localWrites.size - kept > 0) parts.push(`${plan.localWrites.size - kept} pulled`);
    if (plan.remoteWrites.size > 0) parts.push(`${plan.remoteWrites.size} pushed`);
    if (plan.merged.length > 0) parts.push(`${plan.merged.length} merged`);
    if (kept > 0) parts.push(`${kept} kept (changed locally during the sync)`);
    for (const conflict of plan.conflicts) log(`conflict in ${conflict.rel}: kept the ${conflict.winner} copy; the other is under ${project}/${CONFLICTS_DIR}/`);
    log(parts.length > 0 ? `synced ${project}: ${parts.join(", ")}` : `${project} already up to date`);
    return { changed: plan.localWrites.size + plan.remoteWrites.size > 0, ...plan, head, retries: attempt };
  }
}

export function sync(opts, { log = console.log, isPrivate = defaultIsPrivate, now = () => new Date(), device = hostname(), beforePush } = {}) {
  const harness = opts.harness ?? join(process.cwd(), ".harness");
  // With --harness and no --project, the project is the repo that holds that .harness.
  const project = opts.project ?? projectName(opts.harness ? dirname(harness) : process.cwd());
  const cloneDir = opts.cloneDir ?? join(homedir(), ".orchestrator", "harness-state-clone");
  if (!isPrivate(opts.remote)) throw new Error(`${opts.remote} is not private; refusing to store .harness there`);

  const release = acquireLock(harness);
  try {
    if (opts.mode === "sync") return syncMerge({ ...opts, harness, project, cloneDir }, { log, now: () => now().getTime(), device, beforePush });
    return copySync(opts, { harness, project, cloneDir, log, now, device });
  } finally {
    release();
  }
}

function copySync(opts, { harness, project, cloneDir, log, now, device }) {
  const remoteHead = openClone(cloneDir, opts.remote);
  const base = readBase(harness);
  const stored = join(cloneDir, project);
  const meta = existsSync(join(stored, META_FILE)) ? JSON.parse(readFileSync(join(stored, META_FILE), "utf8")) : undefined;

  if (opts.mode === "push") {
    if (remoteHead !== (base.commit ?? "") && !opts.force) {
      const by = meta ? ` from ${meta.device} at ${meta.at}` : "";
      throw new Error(`remote has newer state${by}; pull first, or push --force to overwrite it`);
    }
    mkdirSync(stored, { recursive: true });
    replaceTree(harness, stored);
    writeFileSync(join(stored, META_FILE), `${JSON.stringify({ device, at: now().toISOString() }, null, 2)}\n`);
    git(cloneDir, "add", "-A", project);
    if (git(cloneDir, "status", "--porcelain") === "") {
      log("already up to date");
      writeBase(harness, remoteHead);
      return { changed: false };
    }
    git(cloneDir, "-c", "user.name=harness-sync", "-c", "user.email=harness-sync@localhost", "commit", "--quiet", "-m", `Sync ${project} .harness from ${device}`);
    git(cloneDir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
    writeBase(harness, git(cloneDir, "rev-parse", "HEAD"));
    log(`pushed ${project} (${files(stored).length} files)`);
    return { changed: true };
  }

  if (!existsSync(stored)) throw new Error(`nothing stored for ${project} yet; push from the device that has it`);
  if (!opts.force && files(harness).length > 0 && hashTree(harness) !== base.hash) {
    throw new Error("local .harness has changes that were never pushed; push first, or pull --force to overwrite them");
  }
  mkdirSync(harness, { recursive: true });
  replaceTree(stored, harness);
  writeBase(harness, remoteHead);
  log(`pulled ${project}${meta ? ` (from ${meta.device} at ${meta.at})` : ""}`);
  return { changed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let logFile;
  const say = (stream, text) => {
    stream(text);
    if (!logFile) return;
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} ${text}\n`);
    } catch {
      // The log is a record; failing to write it never fails the sync.
    }
  };
  try {
    const opts = parseArgs(process.argv.slice(2));
    logFile = opts.log;
    sync(opts, { log: (text) => say(console.log, text) });
  } catch (error) {
    say(console.error, error.message);
    process.exitCode = error instanceof SyncBusyError ? BUSY_EXIT_CODE : 1;
  }
}
