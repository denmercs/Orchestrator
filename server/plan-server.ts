import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PLAN_MD } from "./plan-render";

// Paseo's in-app browser only opens http(s) URLs, so phase plans are served from here: one
// loopback-only server, one random token per phase or debrief page, nothing else readable. The page reloads
// itself when architecture.md changes, so it follows the architecture session as it writes.

type Phase = { render(): string | null; epicDir: string };
type DebriefPage = { dir: string; done(): { ok: boolean; error: string | null } };

// One route prefix per adapter, each with its own token map, so a token only opens the adapter that issued it.
type Adapter<T> = {
  prefix: string;
  items: Map<string, T>;
  tokens: Map<string, string>;
  handle(item: T, rest: string, req: IncomingMessage, res: ServerResponse): void;
};

let server: Server | null = null;
let port: Promise<number> | null = null;

const RELOAD = `<script>
(() => {
  let seen = null;
  setInterval(async () => {
    try {
      const v = await (await fetch(location.pathname + "/version", { cache: "no-store" })).text();
      if (seen !== null && v !== seen) location.reload();
      seen = v;
    } catch {}
  }, 2000);
})();
</script>`;

const version = (epicDir: string) => {
  const file = join(epicDir, PLAN_MD);
  return existsSync(file) ? String(statSync(file).mtimeMs) : "";
};

const plans: Adapter<Phase> = {
  prefix: "plan",
  items: new Map(),
  tokens: new Map(),
  handle(phase, rest, req, res) {
    if (req.method !== "GET" || (rest !== "" && rest !== "/version")) {
      res.writeHead(404).end();
      return;
    }
    if (rest) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end(version(phase.epicDir));
      return;
    }
    const file = phase.render();
    if (!file) {
      res.writeHead(404, { "content-type": "text/plain" }).end("This phase has no architecture.md yet.");
      return;
    }
    const html = readFileSync(file, "utf8").replace("</body>", `${RELOAD}\n</body>`);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
  },
};

const debriefs: Adapter<DebriefPage> = {
  prefix: "debrief",
  items: new Map(),
  tokens: new Map(),
  handle(page, rest, req, res) {
    if (req.method === "GET" && rest === "/") {
      const file = join(page.dir, "debrief.html");
      if (!existsSync(file)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(file, "utf8"));
      return;
    }
    if (req.method === "POST" && rest === "/done") {
      const result = page.done();
      res.writeHead(result.ok ? 200 : 409, { "content-type": "text/plain" }).end(result.ok ? "ok" : result.error ?? "");
      return;
    }
    res.writeHead(404).end();
  },
};

// Hides an adapter's item type behind a typed closure, so the table stays checked without `any`.
function route<T>(adapter: Adapter<T>) {
  return {
    prefix: adapter.prefix,
    serve(token: string, rest: string, req: IncomingMessage, res: ServerResponse) {
      const item = adapter.items.get(token);
      if (item === undefined) return false;
      adapter.handle(item, rest, req, res);
      return true;
    },
  };
}

const routes = [route(plans), route(debriefs)];

function start() {
  port ??= new Promise((resolve, reject) => {
    const created = createServer((req, res) => {
      const m = /^\/([a-z]+)\/([a-f0-9]{48})(\/.*)?$/.exec(req.url?.split("?")[0] ?? "");
      const served = m && routes.find((item) => item.prefix === m[1])?.serve(m[2], m[3] ?? "", req, res);
      if (!served) res.writeHead(404).end();
    });
    server = created;
    created.once("error", reject);
    created.listen(0, "127.0.0.1", () => resolve((created.address() as AddressInfo).port));
  });
  return port;
}

// The adapter's token for a key: the same key always gets the same token.
function register<T>(adapter: Adapter<T>, key: string, item: T) {
  let token = adapter.tokens.get(key);
  if (!token) {
    token = randomBytes(24).toString("hex");
    adapter.tokens.set(key, token);
  }
  adapter.items.set(token, item);
  return token;
}

// The URL that shows this phase's plan; the same phase always gets the same URL.
export async function planUrl(key: string, phase: Phase) {
  const token = register(plans, key, phase);
  return `http://127.0.0.1:${await start()}/plan/${token}`;
}

// The URL of a debrief page. It ends in a slash so the page's `fetch("done")` posts to `<url>done`. The caller supplies
// what Done records, so this file knows nothing of debriefs.
export async function debriefPageUrl(key: string, page: DebriefPage) {
  const token = register(debriefs, key, page);
  return `http://127.0.0.1:${await start()}/debrief/${token}/`;
}

export function stopPlanServer() {
  server?.close();
  server = null;
  port = null;
}
