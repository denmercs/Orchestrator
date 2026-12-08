import assert from "node:assert/strict";
import { test } from "node:test";
import { commandLineBudget, fitsCommandLine, quoteForShell } from "./shell-args.ts";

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

test("a short argv fits the command line", () => {
  assert.equal(fitsCommandLine(args), true);
});

test("the budget counts the quotes win32 adds, so an argv that fits raw can still be too long", () => {
  // Arrange: one spaced arg whose raw length equals the budget; win32 quoting adds two quote characters.
  const spaced = "a ".repeat(commandLineBudget / 2);
  const atBudget = spaced.slice(0, commandLineBudget - 2); // quoted: exactly the budget

  // Act + Assert
  assert.equal(fitsCommandLine([atBudget]), true);
  assert.equal(fitsCommandLine([spaced]), false);
});

test("an argv that joins past the budget does not fit", () => {
  const many = Array.from({ length: 200 }, (_, i) => `test/some/long/path/spec-${i}.test.ts`);
  assert.equal(fitsCommandLine(many), false);
});
