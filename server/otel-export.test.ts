import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readTelemetry, recordTelemetry, type TelemetryRow } from "./context-telemetry";
import { exportStep, type OtlpBody, stepSpans } from "./otel-export";

const START = Date.parse("2026-10-01T10:00:00.000Z");
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);

const stepEnd: TelemetryRow = {
  at: "2026-10-01T10:05:30.000Z", agentId: "a1", provider: "", step: "implement", used: null, max: null,
  event: "step.end", story: "s1", initiative: "init-a", cycle: 2,
  startedAt: "2026-10-01T10:00:00.000Z", durationMs: 330_000, outcome: "blocked", errors: ["secret path /Users/x/file"], cause: "verify",
};

function turn(at: string, toolMs: TelemetryRow["toolMs"]): TelemetryRow {
  return { at, agentId: "a1", provider: "claude", step: "implement", used: 10, max: 100, event: "turn", story: "s1", initiative: "init-a", toolMs };
}

function spansOf(body: OtlpBody) {
  return body.resourceSpans[0].scopeSpans[0].spans;
}

test("a blocked step becomes one ERROR root span, and each tool call a child span with its own start", () => {
  // Arrange: one turn with a timed failed Bash and a Read that has no recorded start (an older row).
  const rows = [turn("2026-10-01T10:02:00.000Z", [
    { name: "Bash", ms: 5_000, at: START + 10_000, error: true },
    { name: "Read", ms: 200 },
  ])];
  // Act
  const { body, spans } = stepSpans(stepEnd, rows);
  const [step, bash, read] = spansOf(body);
  // Assert: the step span.
  assert.equal(spans, 3);
  assert.equal(step.name, "step implement");
  assert.equal(step.startTimeUnixNano, nanos(START));
  assert.equal(step.endTimeUnixNano, nanos(START + 330_000));
  assert.equal(step.status.code, 2);
  assert.equal(step.parentSpanId, undefined);
  assert.match(step.spanId, /^[0-9a-f]{16}$/);
  assert.match(step.traceId, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.fromEntries(step.attributes.map((a) => [a.key, "stringValue" in a.value ? a.value.stringValue : a.value.intValue])), {
    "orchestrator.story": "s1", "orchestrator.initiative": "init-a", "orchestrator.step": "implement",
    "orchestrator.cycle": "2", "orchestrator.outcome": "blocked", "orchestrator.cause": "verify",
  });
  // Assert: the tool spans hang off the step in the same trace.
  assert.equal(bash.name, "Bash");
  assert.equal(bash.parentSpanId, step.spanId);
  assert.equal(bash.traceId, step.traceId);
  assert.equal(bash.startTimeUnixNano, nanos(START + 10_000));
  assert.equal(bash.endTimeUnixNano, nanos(START + 15_000));
  assert.equal(bash.status.code, 2);
  // Assert: a tool with no `at` ends at the turn's `at`.
  assert.equal(read.endTimeUnixNano, nanos(Date.parse("2026-10-01T10:02:00.000Z")));
  assert.equal(read.startTimeUnixNano, nanos(Date.parse("2026-10-01T10:02:00.000Z") - 200));
  assert.equal(read.status.code, 1);
});

test("only allowlisted attribute keys are exported, and the error text appears nowhere in the body", () => {
  // Arrange
  const allowed = new Set([
    "orchestrator.story", "orchestrator.initiative", "orchestrator.step", "orchestrator.cycle",
    "orchestrator.outcome", "orchestrator.cause", "orchestrator.tool",
  ]);
  // Act
  const { body } = stepSpans(stepEnd, [turn("2026-10-01T10:02:00.000Z", [{ name: "Bash", ms: 1, at: START }])]);
  // Assert
  for (const span of spansOf(body)) for (const attr of span.attributes) assert.ok(allowed.has(attr.key), attr.key);
  assert.equal(JSON.stringify(body).includes("secret path"), false);
  assert.equal(JSON.stringify(body).includes("agentId"), false);
});

test("every step of a story shares one trace id, and a step with no tool calls is one span", () => {
  // Act
  const first = stepSpans(stepEnd, []);
  const second = stepSpans({ ...stepEnd, step: "review" }, []);
  // Assert
  assert.equal(first.spans, 1);
  assert.equal(spansOf(first.body)[0].traceId, spansOf(second.body)[0].traceId);
  assert.notEqual(spansOf(first.body)[0].spanId, spansOf(second.body)[0].spanId);
});

test("tool spans past the cap are dropped and counted", () => {
  // Arrange: 503 tool calls in one turn.
  const toolMs = Array.from({ length: 503 }, () => ({ name: "Read", ms: 1, at: START }));
  // Act
  const { spans, dropped } = stepSpans(stepEnd, [turn("2026-10-01T10:02:00.000Z", toolMs)]);
  // Assert: the step span plus 500 tool spans.
  assert.equal(spans, 501);
  assert.equal(dropped, 3);
});

// exportStep: reads this step's turns from the telemetry file, posts once, records one `otel.export` row.
let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orchestrator-otel-"));
  file = join(dir, "telemetry.jsonl");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function seed(rows: TelemetryRow[]) {
  for (const row of rows) await recordTelemetry(row, file);
}

type Call = { url: string; init: RequestInit };
function stubFetch(answer: (init: RequestInit) => Promise<{ ok: boolean }>) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(init);
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

const matching = turn("2026-10-01T10:02:00.000Z", [{ name: "Bash", ms: 1_000, at: START }]);
const otherStep = { ...turn("2026-10-01T10:02:00.000Z", [{ name: "Edit", ms: 1 }]), step: "review" };
const otherStory = { ...turn("2026-10-01T10:02:00.000Z", [{ name: "Grep", ms: 1 }]), story: "s2" };
const beforeStart = turn("2026-10-01T09:00:00.000Z", [{ name: "Glob", ms: 1 }]);

test("exportStep posts this step's spans once and records one otel.export row", async () => {
  // Arrange: the file holds this step's turn plus turns of another step, another story and before the step began.
  await seed([matching, otherStep, otherStory, beforeStart]);
  const { calls, fetch } = stubFetch(async () => ({ ok: true }));
  // Act
  const result = await exportStep(stepEnd, { endpoint: "http://collector/v1/traces", fetch, file });
  // Assert: one POST carrying the step and its one tool, and the row that records it.
  assert.deepEqual(result, { ok: true, spans: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://collector/v1/traces");
  assert.equal(calls[0].init.method, "POST");
  const names = spansOf(JSON.parse(String(calls[0].init.body))).map((span) => span.name);
  assert.deepEqual(names, ["step implement", "Bash"]);
  const [written] = (await readTelemetry(file)).filter((row) => row.event === "otel.export");
  assert.equal(written.spans, 2);
  assert.equal(written.ok, true);
  assert.equal(written.story, "s1");
});

test("a rejecting fetch resolves with ok false and still records the attempt", async () => {
  // Arrange
  const { fetch } = stubFetch(async () => {
    throw new Error("connection refused");
  });
  // Act
  const result = await exportStep(stepEnd, { endpoint: "http://collector/v1/traces", fetch, file });
  // Assert
  assert.deepEqual(result, { ok: false, spans: 1 });
  const [written] = (await readTelemetry(file)).filter((row) => row.event === "otel.export");
  assert.equal(written.ok, false);
});

test("a non-2xx answer counts as not ok", async () => {
  const { fetch } = stubFetch(async () => ({ ok: false }));
  const result = await exportStep(stepEnd, { endpoint: "http://collector/v1/traces", fetch, file });
  assert.equal(result.ok, false);
});

test("a hanging collector is aborted by the timeout and exportStep resolves ok false", async () => {
  // Arrange: a fetch that only ends when its signal aborts, as the real one does.
  const { fetch } = stubFetch((init) => new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  }));
  // Act
  const result = await exportStep(stepEnd, { endpoint: "http://collector/v1/traces", fetch, file, timeoutMs: 30 });
  // Assert
  assert.equal(result.ok, false);
});

test("sends a step and its tool spans to a live collector", async () => {
  // Arrange: a real local HTTP server standing in for the collector, and this step's turn in the file.
  await seed([matching]);
  const received: { url?: string; contentType?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ url: req.url, contentType: req.headers["content-type"], body });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    // Act: the real global fetch, no stub.
    const result = await exportStep(stepEnd, { endpoint: `http://127.0.0.1:${port}/v1/traces`, file });
    // Assert: the collector got one OTLP JSON POST with the step span and its tool child.
    assert.deepEqual(result, { ok: true, spans: 2 });
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/v1/traces");
    assert.equal(received[0].contentType, "application/json");
    const body = JSON.parse(received[0].body) as OtlpBody;
    const [step, tool] = body.resourceSpans[0].scopeSpans[0].spans;
    assert.equal(step.name, "step implement");
    assert.equal(tool.name, "Bash");
    assert.equal(tool.parentSpanId, step.spanId);
    // Nanosecond times are strings in OTLP JSON: they overflow a JSON number.
    assert.equal(typeof step.startTimeUnixNano, "string");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});
