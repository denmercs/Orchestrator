import assert from "node:assert/strict";
import { test } from "node:test";
import { vitestArgs } from "./vitest.ts";
import type { RunRequest } from "./types.ts";

const plain: RunRequest = { root: "/repo", tests: ["a.test.ts"], env: {} };

test("a test name pattern is passed as one -t argument", () => {
  // Arrange: a pattern with spaces and regex characters, which must stay one argv element.
  const request = { ...plain, testNamePattern: "adds (two) numbers" };

  // Act
  const args = vitestArgs(request);

  // Assert: the plain args, then -t and the untouched pattern.
  assert.deepEqual(args, [...vitestArgs(plain), "-t", "adds (two) numbers"]);
});

test("a shuffle seed turns on seeded shuffling", () => {
  // Arrange
  const request = { ...plain, shuffleSeed: 42 };

  // Act
  const args = vitestArgs(request);

  // Assert: shuffling on with that seed, so a flake check can repeat an order.
  assert.deepEqual(args, [...vitestArgs(plain), "--sequence.shuffle", "--sequence.seed=42"]);
});

test("a plain request adds neither control", () => {
  // Arrange + Act
  const args = vitestArgs(plain);

  // Assert: ordinary runs keep file order and run every test.
  assert.ok(!args.includes("-t"));
  assert.ok(!args.some((arg) => arg.startsWith("--sequence")));
});
