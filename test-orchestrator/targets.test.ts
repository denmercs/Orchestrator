import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hasTvosTarget } from "./targets.ts";

const fixtures = join(import.meta.dirname, "fixtures");

function repoWithPackage(contents: string): string {
  const root = mkdtempSync(join(tmpdir(), "targets-"));
  writeFileSync(join(root, "package.json"), contents);
  return root;
}

// Runs the body against fresh temp repos and removes them afterwards.
function withRepos(contents: string[], body: (...roots: string[]) => void): void {
  const roots = contents.map(repoWithPackage);
  try {
    body(...roots);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
}

test("a repo whose Xcode project builds against the appletvos SDK has a tvOS target", () => {
  // Arrange: the tvos-app fixture's project file targets the appletvos SDK.
  const root = join(fixtures, "tvos-app");

  // Act
  const found = hasTvosTarget(root);

  // Assert
  assert.equal(found, true);
});

test("a react-native dependency aliased to react-native-tvos is a tvOS target, in dependencies or devDependencies", () => {
  // Arrange
  const alias = '"react-native": "npm:react-native-tvos@0.73.6-0"';

  withRepos([`{ "dependencies": { ${alias} } }`, `{ "devDependencies": { ${alias} } }`], (inDependencies, inDev) => {
    // Act and assert
    assert.equal(hasTvosTarget(inDependencies), true);
    assert.equal(hasTvosTarget(inDev), true);
  });
});

test("repos with no tvOS signal have no tvOS target: plain react-native, other fixtures, a missing dir", () => {
  // Arrange: plain react-native is the near miss, the alias must be what counts
  withRepos(['{ "dependencies": { "react-native": "0.73.6" } }'], (plain) => {
    // Act and assert
    assert.equal(hasTvosTarget(plain), false);
    assert.equal(hasTvosTarget(join(fixtures, "maestro-app")), false);
    assert.equal(hasTvosTarget(join(fixtures, "vitest-app")), false);
    assert.equal(hasTvosTarget(join(tmpdir(), "targets-no-such-dir")), false);
  });
});

test("an iOS-only Xcode project and an invalid package.json are not tvOS targets and do not throw", () => {
  // Arrange
  withRepos(["{ not json"], (root) => {
    mkdirSync(join(root, "ios", "App.xcodeproj"), { recursive: true });
    writeFileSync(join(root, "ios", "App.xcodeproj", "project.pbxproj"), "SDKROOT = iphoneos;\n");

    // Act and assert
    assert.equal(hasTvosTarget(root), false);
  });
});
