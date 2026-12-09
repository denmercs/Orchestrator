import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequest, MAX_BODY_BYTES, securityHeaders } from "./console-security";

const expected = { token: "a".repeat(48), port: 47615 };
const host = "127.0.0.1:47615";
const origin = "http://127.0.0.1:47615";
const get = (over: Record<string, string | undefined> = {}, url = `/${expected.token}/api/board`) =>
  checkRequest({ method: "GET", url, headers: { host, ...over } }, expected);
const post = (over: Record<string, string | undefined> = {}, url = `/${expected.token}/api/act/approve`) =>
  checkRequest(
    { method: "POST", url, headers: { host, origin, "content-type": "application/json", ...over } },
    expected,
  );

test("a good GET and a good POST are allowed, on 127.0.0.1 and localhost", () => {
  assert.deepEqual(get(), { ok: true });
  assert.deepEqual(post(), { ok: true });
  assert.deepEqual(get({ host: "localhost:47615" }), { ok: true });
  assert.deepEqual(post({ host: "localhost:47615", origin: "http://localhost:47615" }), { ok: true });
  assert.deepEqual(post({ "content-type": "application/json; charset=utf-8" }), { ok: true });
  assert.deepEqual(get({ origin }), { ok: true });
});

test("a wrong token, a short token, no token or a wrong Host answers 404", () => {
  assert.deepEqual(get({}, `/${"b".repeat(48)}/api/board`), { ok: false, status: 404 });
  assert.deepEqual(get({}, `/${"a".repeat(47)}/api/board`), { ok: false, status: 404 });
  assert.deepEqual(get({}, `/${expected.token}x/api/board`), { ok: false, status: 404 });
  assert.deepEqual(get({}, "/"), { ok: false, status: 404 });
  assert.deepEqual(get({ host: "evil.example:47615" }), { ok: false, status: 404 });
  assert.deepEqual(get({ host: "127.0.0.1:9999" }), { ok: false, status: 404 });
  assert.deepEqual(get({ host: undefined }), { ok: false, status: 404 });
});

test("a POST with no Origin or a foreign Origin is refused, and so is a GET with a foreign Origin", () => {
  assert.equal(post({ origin: undefined }).ok, false);
  assert.equal(post({ origin: "https://evil.example" }).ok, false);
  assert.equal(post({ origin: "http://127.0.0.1:9999" }).ok, false);
  assert.equal(get({ origin: "https://evil.example" }).ok, false);
});

test("a POST that is not application/json is refused", () => {
  assert.equal(post({ "content-type": "application/x-www-form-urlencoded" }).ok, false);
  assert.equal(post({ "content-type": "text/plain" }).ok, false);
  assert.equal(post({ "content-type": undefined }).ok, false);
});

test("OPTIONS and other methods answer 404", () => {
  const options = checkRequest({ method: "OPTIONS", url: `/${expected.token}/api/board`, headers: { host, origin } }, expected);
  assert.deepEqual(options, { ok: false, status: 404 });
  assert.deepEqual(checkRequest({ method: "PUT", url: `/${expected.token}/`, headers: { host, origin } }, expected), {
    ok: false,
    status: 404,
  });
});

test("security headers carry the CSP, no-referrer and nosniff, and no CORS header", () => {
  const headers = securityHeaders();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.match(lower["content-security-policy"], /default-src 'self'/);
  assert.match(lower["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(lower["referrer-policy"], "no-referrer");
  assert.equal(lower["x-content-type-options"], "nosniff");
  assert.deepEqual(Object.keys(lower).filter((k) => k.startsWith("access-control-")), []);
  assert.equal(MAX_BODY_BYTES, 64 * 1024);
});
