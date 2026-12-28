import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { factoryDir, sliceDir } from "./factory-layout";
import { factoryReposFile } from "./factory-repos";
import { sliceStory } from "./factory-slice-story";

const put = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

test("sliceStory strips CRLF frontmatter from the story body", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-slice-story-"));
  try {
    put(join(sliceDir(root, "01-m", "01-a"), "state.md"), "---\r\nphase: build\r\nstory: story.md\r\n---\r\n");
    put(join(root, "story.md"), "---\r\nid: S1\r\nstatus: todo\r\n---\r\n\r\n# Body\r\n");
    const found = await sliceStory(async () => root, { kind: "factory-seat", "factory-slice": "01-a", "factory-mission": "01-m" });
    assert.equal(found?.story.id, "S1");
    assert.equal(found?.story.body, "\r\n# Body\r\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sliceStory finds a slice in a repo listed in the harness factory's repos.json", async () => {
  const harness = mkdtempSync(join(tmpdir(), "factory-slice-story-home-"));
  const other = mkdtempSync(join(tmpdir(), "factory-slice-story-other-"));
  try {
    mkdirSync(factoryDir(harness), { recursive: true });
    writeFileSync(factoryReposFile(harness), JSON.stringify([other]));
    put(join(sliceDir(other, "qp", "s1"), "state.md"), "---\nphase: build\nstory: story.md\n---\n");
    put(join(other, "story.md"), "---\nid: QP1\n---\n\n# Body\n");
    const found = await sliceStory(async () => harness, { kind: "factory-seat", "factory-slice": "s1", "factory-mission": "qp" });
    assert.equal(found?.root, other);
    assert.equal(found?.story.id, "QP1");
  } finally {
    rmSync(harness, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});
