import assert from "node:assert/strict";
import { test } from "node:test";
import { vitestArgs } from "./vitest.ts";
import type { RunRequest } from "./types.ts";

const plain: RunRequest = { root: "/repo", tests: ["a.test.ts"], env: {} };

test("a test name pattern is passed as one -t argument", () => {
  const args = vitestArgs({ ...plain, testNamePattern: "adds (two) numbers" });
  assert.deepEqual(args, [...vitestArgs(plain), "-t", "adds (two) numbers"]);
});

test("a shuffle seed turns on seeded shuffling", () => {
  const args = vitestArgs({ ...plain, shuffleSeed: 42 });
  assert.deepEqual(args, [...vitestArgs(plain), "--sequence.shuffle", "--sequence.seed=42"]);
});

test("a plain request adds neither control", () => {
  const args = vitestArgs(plain);
  assert.ok(!args.includes("-t"));
  assert.ok(!args.some((arg) => arg.startsWith("--sequence")));
});
