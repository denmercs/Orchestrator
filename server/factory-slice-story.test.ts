import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sliceDir } from "./factory-layout";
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
