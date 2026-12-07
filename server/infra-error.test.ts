import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFailure, shortError } from "./infra-error";

test("provider and network drops are infra, the plan limit is a limit, anything else is real", () => {
  const infra = [
    "http/2 stream closed with error code CANCEL",
    "Error: 429 Too Many Requests",
    "API Error: 503 Service Unavailable",
    "API Error: 529 {\"type\":\"overloaded_error\"}",
    "Overloaded",
    "RESOURCE_EXHAUSTED: quota",
    "resource_exhausted",
    "You are being rate limited",
    "Rate limit reached for requests",
    "read ECONNRESET",
    "socket hang up",
    "TypeError: fetch failed",
    "Request timed out",
  ];
  for (const text of infra) assert.equal(classifyFailure(text), "infra", text);
  assert.equal(classifyFailure("Claude AI usage limit reached|1760000000"), "limit");
  assert.equal(classifyFailure("You've hit your session limit · resets 3am (America/Chicago)"), "limit");
  for (const text of ["src/a.ts(3,1): error TS2304: Cannot find name 'x'.", "", null, undefined, "Port 5000 is in use"]) {
    assert.equal(classifyFailure(text), "real", String(text));
  }
});

test("a short error is the first line, cut to 160 characters", () => {
  assert.equal(shortError("stream closed\nstack trace"), "stream closed");
  assert.equal(shortError("x".repeat(300)).length, 160);
  assert.equal(shortError(null), "");
});
