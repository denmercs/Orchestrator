import assert from "node:assert/strict";
import { test } from "node:test";
import { shellArgs, vitestArgs } from "./vitest.ts";

test("on Windows an arg with a space is quoted for the shell, so the report path survives; elsewhere args pass through", () => {
  // Arrange: a temp dir with a space, and a test path that needs no quoting.
  const outputFile = "C:\Users\Jane Doe\AppData\Local\Temp\testorch-ab12\report.json";
  const args = vitestArgs(outputFile, ["src/cart.spec.js"]);

  // Act
  const win = shellArgs(args, "win32");
  const posix = shellArgs(args, "linux");

  // Assert: the spaced arg is one quoted token on Windows; plain args stay bare; posix is untouched.
  assert.ok(win.includes(`"--outputFile=${outputFile}"`));
  assert.ok(win.includes("src/cart.spec.js") && win.includes("--reporter=json"));
  assert.deepEqual(posix, args);
});
