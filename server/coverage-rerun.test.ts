import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createRerunRegistry } from "./coverage-rerun.ts";

type FakeChild = EventEmitter & { stderr: EventEmitter };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function checkout(scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rerun-"));
  dirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
  return dir;
}

function fakeSpawn() {
  const calls: { cmd: string; args: string[]; cwd: string }[] = [];
  const children: FakeChild[] = [];
  const spawn = (cmd: string, args: string[], opts: { cwd: string }) => {
    const child = new EventEmitter() as FakeChild;
    child.stderr = new EventEmitter();
    calls.push({ cmd, args, cwd: opts.cwd });
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

test("refuses a second run in the same checkout", () => {
  // Arrange: a checkout with a testorch script and one run already going
  const dir = checkout({ testorch: "x" });
  const fake = fakeSpawn();
  const registry = createRerunRegistry({ spawn: fake.spawn });
  const first = registry.start(dir, "main");
  // Act
  const second = registry.start(dir, "main");
  // Assert: the first started in that checkout with the base; the second is refused and spawned nothing
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.ok ? "" : second.reason, /already running/i);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].cwd, dir);
  assert.ok(fake.calls[0].args.join(" ").includes("run testorch -- test --base main"));
  // A different checkout is not blocked
  const other = checkout({ testorch: "x" });
  assert.equal(registry.start(other, "main").ok, true);
});

test("refuses a checkout with no testorch script", () => {
  // Arrange: a checkout whose package.json has no testorch script
  const dir = checkout({ test: "x" });
  const fake = fakeSpawn();
  const registry = createRerunRegistry({ spawn: fake.spawn });
  // Act
  const hasScript = registry.hasScript(dir);
  const result = registry.start(dir, "main");
  // Assert
  assert.equal(hasScript, false);
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.reason, /testorch/);
  assert.equal(fake.calls.length, 0);
  assert.equal(registry.hasScript(checkout({ testorch: "x" })), true);
});

test("status goes running then idle, or failed with the exit reason", () => {
  // Arrange
  const dir = checkout({ testorch: "x" });
  const fake = fakeSpawn();
  const registry = createRerunRegistry({ spawn: fake.spawn });
  assert.deepEqual(registry.status(dir), { state: "idle" });

  // Act + Assert: a run that exits 0 ends idle
  registry.start(dir, "main");
  assert.deepEqual(registry.status(dir), { state: "running" });
  fake.children[0].emit("close", 0);
  assert.deepEqual(registry.status(dir), { state: "idle" });

  // A failing run carries the exit code and the last stderr line, and a new run can start after it
  registry.start(dir, "main");
  fake.children[1].stderr.emit("data", Buffer.from("noise\nboom: no base\n"));
  fake.children[1].emit("close", 2);
  assert.deepEqual(registry.status(dir), { state: "failed", exitCode: 2, reason: "boom: no base" });
  assert.equal(registry.start(dir, "main").ok, true);
  assert.deepEqual(registry.status(dir), { state: "running" });
});
