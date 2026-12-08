import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Helpers that let tests run on Windows as well as POSIX.

// Writes a Node script as `<dir>/<name>` (name should end in .mjs) and returns its path.
// `gh()` runs a GH_BIN that ends in .mjs/.cjs/.js through node, so the stub works on every OS.
export function nodeStub(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, source.startsWith("#!") ? source : `#!/usr/bin/env node\n${source}`);
  chmodSync(path, 0o755);
  return path;
}

// True when this OS lets the process create symlinks (Windows needs admin or Developer Mode).
export function canSymlink() {
  const dir = mkdtempSync(join(tmpdir(), "symlink-probe-"));
  try {
    symlinkSync(dir, join(dir, "link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Pass as a test's `skip` option: false when symlinks work, else the reason. Probed once per module.
export const SKIP_NO_SYMLINKS = canSymlink() ? false : "this OS refuses symlinks (Windows without Developer Mode)";

// Points the home folder at `dir`; os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
// Returns a function that restores both.
export function withHome(dir) {
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
