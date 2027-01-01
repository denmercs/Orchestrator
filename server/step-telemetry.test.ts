import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readTelemetry } from "./context-telemetry";
import { readStoryFiles } from "./harness-layout";
import { endStep, stepEndRow } from "./step-telemetry";

let root: string;
let epic: string;
let file: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orchestrator-step-telemetry-"));
  epic = join(root, ".harness", "initiatives", "init-a", "phases", "p1");
  await mkdir(join(epic, "stories"), { recursive: true });
  file = join(root, "telemetry.jsonl");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function storyWith(id: string, frontmatter: string) {
  await writeFile(join(epic, "stories", `${id}.md`), `---\nid: ${id}\n${frontmatter}\n---\n\nBody\n`, "utf8");
  return readStoryFiles(epic).find((story) => story.id === id)!;
}

const STARTED = "2026-10-01T10:00:00.000Z";
const NOW = new Date("2026-10-01T10:05:30.000Z");

test("stepEndRow builds the row from the story's frontmatter and the clock", async () => {
  // Arrange: a story with a running implement step.
  const story = await storyWith("s1", `step: implement\nstep_started_at: ${STARTED}`);

  // Act
  const row = stepEndRow(story, "blocked", ["no network"], NOW);

  // Assert: every field of the row.
  assert.ok(row);
  assert.equal(row.event, "step.end");
  assert.equal(row.step, "implement");
  assert.equal(row.story, "s1");
  assert.equal(row.initiative, "init-a");
  assert.equal(row.startedAt, STARTED);
  assert.equal(row.durationMs, 330_000);
  assert.equal(row.outcome, "blocked");
  assert.deepEqual(row.errors, ["no network"]);
  assert.equal(row.at, NOW.toISOString());
});

test("a story with no step_started_at has no row", async () => {
  const story = await storyWith("s2", "step: implement");
  assert.equal(stepEndRow(story, "done", [], NOW), null);

  // endStep writes nothing for it either (the file stays absent).
  await endStep(story, "done", [], { now: NOW, file });
  assert.deepEqual(await readTelemetry(file), []);
});

test("endStep writes one row per step start, and a second call for the same start writes none", async () => {
  const story = await storyWith("s3", `step: plan\nstep_started_at: ${STARTED}`);

  await endStep(story, "done", [], { now: NOW, file });
  // The second call reads the story fresh from disk, as a later turn end would.
  const again = readStoryFiles(epic).find((s) => s.id === "s3")!;
  await endStep(again, "canceled", ["stopped"], { now: new Date("2026-10-01T11:00:00.000Z"), file });

  const rows = (await readTelemetry(file)).filter((row) => row.story === "s3");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "done");
  assert.equal(rows[0].durationMs, 330_000);
  assert.match(await readFile(join(epic, "stories", "s3.md"), "utf8"), new RegExp(`step_ended: ${STARTED}`));

  // A later step start on the same story is a new step and writes its own row.
  const next = await storyWith("s3", `step: implement\nstep_started_at: 2026-10-01T12:00:00.000Z\nstep_ended: ${STARTED}`);
  await endStep(next, "done", [], { now: new Date("2026-10-01T12:01:00.000Z"), file });
  assert.equal((await readTelemetry(file)).filter((row) => row.story === "s3").length, 2);
});

test("a stale story handed in after the step already ended writes no second row", async () => {
  // Arrange: the step ended done and was recorded; a caller still holds the story as it was read before that.
  const stale = await storyWith("s4", `step: implement\nstep_started_at: ${STARTED}`);
  const staleMeta = { ...stale.meta };
  await endStep(stale, "done", [], { now: NOW, file });

  // Act: a block() holding the old read tries to end the same step.
  await endStep({ ...stale, meta: staleMeta }, "blocked", ["late"], { now: new Date("2026-10-01T10:09:00.000Z"), file });

  // Assert: still the one done row.
  const rows = (await readTelemetry(file)).filter((row) => row.story === "s4");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "done");
});

test("an unparsable start time leaves durationMs out, and a cycle that is not all digits is null", async () => {
  const story = await storyWith("s5", "step: implement\nstep_started_at: not-a-date\ncycle: 2a");

  const row = stepEndRow(story, "done", [], NOW);

  assert.ok(row);
  assert.equal("durationMs" in row, false);
  assert.equal(row.cycle, null);
  assert.equal(stepEndRow({ ...story, meta: { ...story.meta, cycle: "3" } }, "done", [], NOW)?.cycle, 3);
});

test("a failed telemetry write does not throw", async () => {
  // Arrange: the telemetry file is a directory, so appending to it fails.
  const story = await storyWith("s6", `step: plan\nstep_started_at: ${STARTED}`);

  // Act + Assert: endStep still resolves.
  await assert.doesNotReject(endStep(story, "done", [], { now: NOW, file: root }));
});

test("stepEndRow writes the cause on the row, and leaves it off when none is given", async () => {
  const story = await storyWith("s4", `step: implement\nstep_started_at: ${STARTED}`);

  // A loop-ended attempt names why; the reader of the row tells loop-caused from story-caused by it.
  const caused = stepEndRow(story, "blocked", ["gone"], NOW, "session-died");
  assert.equal(caused?.cause, "session-died");

  // Without one the key is absent (old rows and story-caused ends look the same).
  const plain = stepEndRow(story, "done", [], NOW);
  assert.ok(plain);
  assert.equal("cause" in plain, false);
});

test("endStep records the cause in the telemetry file", async () => {
  const story = await storyWith("s5", `step: implement\nstep_started_at: ${STARTED}`);

  await endStep(story, "failed", ["died"], { now: NOW, file, cause: "provider-error" });

  const rows = (await readTelemetry(file)).filter((row) => row.story === "s5");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cause, "provider-error");
});

test("endStep hands the row to the exporter only when an endpoint is set, and never waits for it", async () => {
  // Arrange: one story per case; the exporter stub records its rows.
  const seen: string[] = [];
  const exporter = async (row: { story?: string | null }) => {
    seen.push(String(row.story));
  };
  const off = await storyWith("o1", `step: plan\nstep_started_at: ${STARTED}`);
  const on = await storyWith("o2", `step: plan\nstep_started_at: ${STARTED}`);
  const hang = await storyWith("o3", `step: plan\nstep_started_at: ${STARTED}`);
  const saved = process.env.ORCHESTRATOR_OTEL_ENDPOINT;
  delete process.env.ORCHESTRATOR_OTEL_ENDPOINT;

  try {
    // Act + Assert: no endpoint, no call; the step row is still written.
    await endStep(off, "done", [], { now: NOW, file, exporter });
    assert.deepEqual(seen, []);
    assert.equal((await readTelemetry(file)).filter((row) => row.story === "o1").length, 1);

    // An endpoint from the options: one call with the row that was written.
    await endStep(on, "done", [], { now: NOW, file, exporter, endpoint: "http://collector/v1/traces" });
    assert.deepEqual(seen, ["o2"]);

    // An endpoint from the environment counts too.
    process.env.ORCHESTRATOR_OTEL_ENDPOINT = "http://collector/v1/traces";
    const env = await storyWith("o4", `step: plan\nstep_started_at: ${STARTED}`);
    await endStep(env, "done", [], { now: NOW, file, exporter });
    assert.deepEqual(seen, ["o2", "o4"]);

    // An exporter that never settles does not hold endStep back.
    await endStep(hang, "done", [], { now: NOW, file, exporter: () => new Promise(() => undefined) });
  } finally {
    if (saved === undefined) delete process.env.ORCHESTRATOR_OTEL_ENDPOINT;
    else process.env.ORCHESTRATOR_OTEL_ENDPOINT = saved;
  }
});

test("an exporter that rejects or throws does not make endStep throw", async () => {
  const endpoint = "http://collector/v1/traces";
  const rejecting = await storyWith("o5", `step: plan\nstep_started_at: ${STARTED}`);
  const throwing = await storyWith("o6", `step: plan\nstep_started_at: ${STARTED}`);

  await assert.doesNotReject(endStep(rejecting, "done", [], { now: NOW, file, endpoint, exporter: () => Promise.reject(new Error("x")) }));
  await assert.doesNotReject(endStep(throwing, "done", [], {
    now: NOW, file, endpoint, exporter: () => {
      throw new Error("y");
    },
  }));
  // The step rows were written before the exporter ran.
  assert.equal((await readTelemetry(file)).filter((row) => row.story === "o5" || row.story === "o6").length, 2);
});
