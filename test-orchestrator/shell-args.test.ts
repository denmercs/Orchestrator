import assert from "node:assert/strict";
import { test } from "node:test";
import { quoteForShell } from "./shell-args.ts";

const outputFile = String.raw`C:\Users\Jane Doe\AppData\Local\Temp\testorch-ab12\report.json`;
const args = ["vitest", "run", "--reporter=json", `--outputFile=${outputFile}`, "src/cart.spec.js"];

test("on Windows an arg with a space becomes one quoted token and plain args stay bare", () => {
  // Arrange + Act
  const quoted = quoteForShell(args, "win32");

  // Assert: the spaced path survives the shell as one token; the others are untouched.
  assert.deepEqual(quoted, ["vitest", "run", "--reporter=json", `"--outputFile=${outputFile}"`, "src/cart.spec.js"]);
});

test("elsewhere the args pass through untouched", () => {
  assert.deepEqual(quoteForShell(args, "linux"), args);
});

test("on Windows an arg with a cmd metacharacter is quoted, so an anchored test pattern keeps its ^ and $", () => {
  // Arrange: a one-word anchored pattern, and names with & | < > ( ) % !.
  const patterns = ["^discount$", "a&b", "a|b", "a<b>c", "f(x)", "100%", "wow!"];

  // Act
  const quoted = quoteForShell(patterns, "win32");

  // Assert: each one is wrapped in quotes as one token.
  assert.deepEqual(quoted, patterns.map((p) => `"${p}"`));
});
