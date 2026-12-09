import { timingSafeEqual } from "node:crypto";

/** POST bodies larger than this are refused by the server. */
export const MAX_BODY_BYTES = 64 * 1024;

export type SecurityRequest = {
  method: string | undefined;
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
};
export type SecurityVerdict = { ok: true } | { ok: false; status: number };

function header(req: SecurityRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One gate before routing: token, Host, Origin, method and content type. */
export function checkRequest(req: SecurityRequest, expected: { token: string; port: number }): SecurityVerdict {
  const refuse = (status: number): SecurityVerdict => ({ ok: false, status });
  const method = req.method ?? "";
  if (method !== "GET" && method !== "POST") return refuse(404);

  const path = (req.url ?? "").split(/[?#]/)[0];
  const [, first = ""] = path.split("/");
  if (!path.startsWith("/") || !sameToken(first, expected.token)) return refuse(404);

  const hosts = [`127.0.0.1:${expected.port}`, `localhost:${expected.port}`];
  const host = header(req, "host");
  if (host === undefined || !hosts.includes(host)) return refuse(404);

  const origin = header(req, "origin");
  if (method === "POST" && origin === undefined) return refuse(403);
  if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) return refuse(403);

  if (method === "POST") {
    const type = (header(req, "content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return refuse(415);
  }
  return { ok: true };
}

/** Headers for every response. Never any access-control-* header. */
export function securityHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}
