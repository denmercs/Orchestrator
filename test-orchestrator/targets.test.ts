import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

test("a repo whose Xcode project builds against the appletvos SDK has a tvOS target", () => {
  assert.equal(hasTvosTarget(join(fixtures, "tvos-app")), true);
});

test("a react-native dependency aliased to react-native-tvos is a tvOS target, in dependencies or devDependencies", () => {
  // Arrange
  const alias = '"react-native": "npm:react-native-tvos@0.73.6-0"';
  const inDependencies = repoWithPackage(`{ "dependencies": { ${alias} } }`);
  const inDev = repoWithPackage(`{ "devDependencies": { ${alias} } }`);

  // Act and assert
  assert.equal(hasTvosTarget(inDependencies), true);
  assert.equal(hasTvosTarget(inDev), true);
});

test("repos with no tvOS signal have no tvOS target: plain react-native, other fixtures, a missing dir", () => {
  // Arrange: plain react-native is the near miss, the alias must be what counts
  const plain = repoWithPackage('{ "dependencies": { "react-native": "0.73.6" } }');

  // Act and assert
  assert.equal(hasTvosTarget(plain), false);
  assert.equal(hasTvosTarget(join(fixtures, "maestro-app")), false);
  assert.equal(hasTvosTarget(join(fixtures, "vitest-app")), false);
  assert.equal(hasTvosTarget(join(tmpdir(), "targets-no-such-dir")), false);
});

test("an iOS-only Xcode project and an invalid package.json are not tvOS targets and do not throw", () => {
  // Arrange
  const root = repoWithPackage("{ not json");
  mkdirSync(join(root, "ios", "App.xcodeproj"), { recursive: true });
  writeFileSync(join(root, "ios", "App.xcodeproj", "project.pbxproj"), "SDKROOT = iphoneos;\n");

  // Act and assert
  assert.equal(hasTvosTarget(root), false);
});
