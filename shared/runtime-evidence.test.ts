import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEvidence, DEFAULT_UI_GLOBS, globMatch, isUiStory } from "./runtime-evidence";

test("globMatch: brace extensions match at the root and nested", () => {
  // Arrange: the default UI glob shape
  const glob = "**/*.{tsx,css}";
  // Assert: root file, nested file and deep file all match
  assert.equal(globMatch(glob, "App.tsx"), true);
  assert.equal(globMatch(glob, "web/src/App.tsx"), true);
  assert.equal(globMatch(glob, "web/src/deep/style.css"), true);
});

test("globMatch: other extensions and partial names do not match", () => {
  const glob = "**/*.{tsx,css}";
  assert.equal(globMatch(glob, "server/index.ts"), false);
  assert.equal(globMatch(glob, "web/App.tsx.bak"), false);
  assert.equal(globMatch(glob, "README.md"), false);
});

test("globMatch: * stays inside one folder, ? is one character", () => {
  assert.equal(globMatch("src/*.ts", "src/a.ts"), true);
  assert.equal(globMatch("src/*.ts", "src/deep/a.ts"), false);
  assert.equal(globMatch("a?.ts", "ab.ts"), true);
  assert.equal(globMatch("a?.ts", "abc.ts"), false);
});

test("isUiStory: a UI path makes the story a UI story, non-UI paths do not", () => {
  assert.equal(DEFAULT_UI_GLOBS[0], "**/*.{tsx,jsx,css,scss,html,vue,svelte}");
  assert.equal(isUiStory(["server/a.ts", "web/Button.tsx"], DEFAULT_UI_GLOBS), true);
  assert.equal(isUiStory(["server/a.ts", "docs/readme.md"], DEFAULT_UI_GLOBS), false);
  assert.equal(isUiStory([], DEFAULT_UI_GLOBS), false);
});

test("isUiStory: custom globs replace the default", () => {
  const custom = ["**/*.astro"];
  assert.equal(isUiStory(["site/Page.astro"], custom), true);
  assert.equal(isUiStory(["web/Button.tsx"], custom), false);
});

test("isUiStory: false turns the check off", () => {
  assert.equal(isUiStory(["web/Button.tsx"], false), false);
});

const head = { headSha: "head-sha", headTree: "head-tree", canStart: true, startReason: "" };

test("checkEvidence: no evidence files fails as missing", () => {
  const result = checkEvidence([], head);
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /missing/i);
});

test("checkEvidence: an ok:false file at head fails with its own reason", () => {
  const files = [{ sha: "head-sha", tree: "other", ok: false, reason: "console error on /home" }];
  const result = checkEvidence(files, head);
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /console error on \/home/);
});

test("checkEvidence: files whose tree and sha both differ from head are stale", () => {
  const files = [{ sha: "old-sha", tree: "old-tree", ok: true }];
  const result = checkEvidence(files, head);
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /stale/i);
});

test("checkEvidence: ok at the head tree passes, even when the sha is the previous commit", () => {
  const files = [{ sha: "old-sha", tree: "head-tree", ok: true }];
  assert.equal(checkEvidence(files, head).status, "pass");
});

test("checkEvidence: ok at the head sha passes", () => {
  const files = [{ sha: "head-sha", tree: "other-tree", ok: true }];
  assert.equal(checkEvidence(files, head).status, "pass");
});

test("checkEvidence: a stale ok file does not hide a failing file at head", () => {
  const files = [
    { sha: "old-sha", tree: "old-tree", ok: true },
    { sha: "x", tree: "head-tree", ok: false, reason: "login page blank" },
  ];
  const result = checkEvidence(files, head);
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /login page blank/);
});

test("checkEvidence: no files and no way to start the app is not-run with the reason", () => {
  const result = checkEvidence([], { ...head, canStart: false, startReason: "no start script" });
  assert.equal(result.status, "not-run");
  assert.equal(result.reason, "no start script");
});

test("checkEvidence: an ok:false file with no reason names the file and the error counts", () => {
  // Arrange: run-the-app leaves reason null when the app ran but logged errors
  const files = [{ file: "run-home.json", sha: "head-sha", ok: false, reason: null, consoleErrors: ["a", "b"], pageErrors: [], failedRequests: [{}] }];
  // Act
  const result = checkEvidence(files, head);
  // Assert
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /run-home\.json is not ok: 2 console errors, 1 failed requests/);
});

test("checkEvidence: a file that is not valid JSON fails outright, even next to a good file at head", () => {
  // Arrange
  const files = [{ file: "run-bad.json", invalid: true }, { file: "run-ok.json", sha: "head-sha", ok: true }];
  // Act
  const result = checkEvidence(files, head);
  // Assert
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /run-bad\.json is not valid JSON/);
});

test("checkEvidence: evidence that says no device is not-run, never pass", () => {
  // Arrange: the device script writes ok:false, reason "no device" when nothing is booted
  const files = [{ file: "run-home.json", sha: "head-sha", ok: false, reason: "no device", platform: "android" }];
  // Act
  const result = checkEvidence(files, head);
  // Assert: the reason says why, and it is not a pass or a fail
  assert.equal(result.status, "not-run");
  assert.match(result.reason ?? "", /no device/);
});

test("checkEvidence: no device next to a real failure at head still fails with the real reason", () => {
  // Arrange
  const files = [
    { file: "run-a.json", sha: "head-sha", ok: false, reason: "no device", platform: "ios" },
    { file: "run-b.json", sha: "head-sha", ok: false, reason: "login page blank" },
  ];
  // Act
  const result = checkEvidence(files, head);
  // Assert
  assert.equal(result.status, "fail");
  assert.match(result.reason ?? "", /login page blank/);
});

test("checkEvidence: no device next to a passing file is not-run, and an ok:false file without a reason is still a fail", () => {
  const noDevice = { file: "run-a.json", sha: "head-sha", ok: false, reason: "no device" };
  // A passing file does not turn the device gap into a pass
  assert.equal(checkEvidence([noDevice, { file: "run-b.json", sha: "head-sha", ok: true }], head).status, "not-run");
  // Only the exact reason counts as no device
  assert.equal(checkEvidence([noDevice, { file: "run-c.json", sha: "head-sha", ok: false, reason: null }], head).status, "fail");
  assert.equal(checkEvidence([{ ...noDevice, reason: "no device found" }], head).status, "fail");
});

test("isUiStory: React Native screens and native UI resources count as UI, native code does not", () => {
  const ui = [
    "app/Home.ios.tsx",
    "src/Camera.android.ts",
    "src/Button.native.js",
    "ios/App/Main.storyboard",
    "ios/App/Cell.xib",
    "ios/App/Images.xcassets/icon.imageset/Contents.json",
    "android/app/src/main/res/layout/main.xml",
    "android/app/src/main/res/values/colors.xml",
  ];
  for (const path of ui) assert.equal(isUiStory([path], DEFAULT_UI_GLOBS), true, path);
  for (const path of ["ios/App/AppDelegate.swift", "ios/App/Bridge.m", "android/app/src/main/java/Main.kt", "android/app/src/main/java/Main.java", "src/util.ts"]) {
    assert.equal(isUiStory([path], DEFAULT_UI_GLOBS), false, path);
  }
});
