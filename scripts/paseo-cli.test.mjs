import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { resolvePaseoSpawn } from "./paseo-cli.mjs";

test("PASEO_CLI takes highest precedence across platforms", () => {
  const out = resolvePaseoSpawn(["run", "--json"], {
    env: { PASEO_CLI: "/custom/paseo" },
    platform: "win32",
    exists: () => false,
  });
  assert.equal(out.command, "/custom/paseo");
  assert.deepEqual(out.args, ["run", "--json"]);
});

test("PASEO_EXE uses Electron runner with platform-specific Resources path", () => {
  const mac = resolvePaseoSpawn(["status"], {
    env: { PASEO_EXE: "/opt/Paseo.app/Contents/MacOS/Paseo" },
    platform: "darwin",
    exists: () => false,
  });
  assert.equal(mac.command, "/opt/Paseo.app/Contents/MacOS/Paseo");
  assert.equal(mac.env.ELECTRON_RUN_AS_NODE, "1");
  assert.match(mac.args[1], /Resources.*node-entrypoint-runner\.js$/);

  const win = resolvePaseoSpawn(["status"], {
    env: { PASEO_EXE: "D:/Apps/Paseo/Paseo.exe" },
    platform: "win32",
    exists: () => false,
  });
  assert.equal(win.command, "D:/Apps/Paseo/Paseo.exe");
  assert.match(win.args[1], /resources.*node-entrypoint-runner\.js$/);
});

test("finds paseo on PATH before platform app-bundle fallback", () => {
  const hit = join("/opt/homebrew/bin", "paseo");
  const mac = resolvePaseoSpawn(["ls"], {
    env: { PATH: "/usr/bin:/opt/homebrew/bin" },
    platform: "darwin",
    exists: (p) => p === hit,
  });
  assert.equal(mac.command, hit);
  assert.deepEqual(mac.args, ["ls"]);

  const winHit = join("C:\\Tools", "paseo.cmd");
  const win = resolvePaseoSpawn(["ls"], {
    env: { PATH: "C:\\Windows\\System32;C:\\Tools" },
    platform: "win32",
    exists: (p) => p === winHit,
  });
  assert.equal(win.command, winHit);
  assert.deepEqual(win.args, ["ls"]);
});

test("falls back to platform app bundle on darwin/win32 and bare paseo on linux", () => {
  const mac = resolvePaseoSpawn(["ls"], { env: {}, platform: "darwin", exists: () => false });
  assert.equal(mac.command, "/Applications/Paseo.app/Contents/MacOS/Paseo");
  assert.equal(mac.env.ELECTRON_RUN_AS_NODE, "1");

  const win = resolvePaseoSpawn(["ls"], {
    env: { "ProgramFiles(x86)": "C:/Program Files (x86)" },
    platform: "win32",
    exists: () => false,
  });
  assert.match(win.command, /Paseo\.exe$/);
  assert.equal(win.env.ELECTRON_RUN_AS_NODE, "1");

  const linux = resolvePaseoSpawn(["ls"], { env: {}, platform: "linux", exists: () => false });
  assert.equal(linux.command, "paseo");
  assert.deepEqual(linux.args, ["ls"]);
});
