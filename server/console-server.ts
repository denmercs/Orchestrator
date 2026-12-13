import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { CONTROL_ACTIONS, PLUGIN_ACTIONS, type ActResult, type ActivityEntry, type AgentLogView, type BoardView, type LandedRow, type LiveStatus, type PlanInitiativeResult, type RepoTargetsView, type StoryView } from "../shared/control-room";
import { checkRequest, MAX_BODY_BYTES, securityHeaders } from "./console-security";
import { loadControlRoomState, savePort } from "./control-room-state";

export type ConsoleServerOptions = {
  /** Preferred port; 0 asks the OS. A taken port falls back to 0 and is saved. */
  port: number;
  stateFile: string;
  webDir: string;
  board: () => BoardView | Promise<BoardView>;
  act: (input: unknown) => Promise<ActResult>;
  /** The plugin's live status for GET api/live. Absent means the route is unknown (404). */
  live?: () => LiveStatus | Promise<LiveStatus>;
  /** The coverage read behind api/coverage and api/coverage/file; without it those routes are 404. */
  coverage?: (route: "summary" | "file", params: Record<string, string>) => Promise<unknown>;
  /** The activity read behind GET api/activity (newest first, at most `limit`); without it that route is 404. */
  activity?: (query: { who?: "you" | "loop"; limit: number }) => ActivityEntry[] | Promise<ActivityEntry[]>;
  /** The landed read behind GET api/landed (query params as sent); without it that route is 404. */
  landed?: (params: Record<string, string>) => Promise<LandedRow[]>;
  /** The repo targets read behind GET api/targets?repo= (target and actual per metric); without it that route is 404. */
  targets?: (repo: string) => Promise<RepoTargetsView | null>;
  /** The story read behind GET api/story/<id> (id and query params as sent); null refuses the request (400). Without it that route is 404. */
  story?: (params: Record<string, string>) => Promise<StoryView | null>;
  /** The agent log behind GET api/agent-log (query params as sent; the reader finds the story's own agent); null refuses the request (400). Without it that route is 404. */
  agentLog?: (params: Record<string, string>) => Promise<AgentLogView | null>;
  /** Plan an initiative in a repo (POST api/plan-initiative, body { repo, title, phase }); without it that route is 404. */
  planInitiative?: (input: { repo: string; title: string; phase: string }) => Promise<PlanInitiativeResult>;
  /** How often the board is rebuilt while an event stream is open. Default 2000. */
  pollMs?: number;
  // How often an idle event stream gets a ": ping" comment; tests inject a short one.
  pingMs?: number;
};

export type ConsoleServer = { url: string; port: number; stop(): Promise<void> };

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const MAX_FILE_BYTES = 2 * 1024 * 1024;

// A file under webDir with an allowed extension, or null. Containment is checked after resolving.
function staticFile(webDir: string, rawPath: string): { body: Buffer; type: string } | null {
  let name: string;
  try {
    name = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const type = TYPES[extname(name).toLowerCase()];
  if (!type || name.includes("\0")) return null;
  const root = resolve(webDir);
  const file = resolve(root, name);
  const rel = relative(root, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return { body: readFileSync(file), type };
  } catch {
    return null;
  }
}

function reply(res: ServerResponse, status: number, headers: Record<string, string> = {}, body = "") {
  res.writeHead(status, { ...securityHeaders(), ...headers }).end(body);
}

// The request body as text, or null when it passes MAX_BODY_BYTES.
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        resolveBody(null);
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolveBody(null));
  });
}

function listen(server: ReturnType<typeof createServer>, port: number) {
  return new Promise<number>((resolvePort, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolvePort((server.address() as AddressInfo).port);
    });
  });
}

export async function startConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  const { token } = loadControlRoomState(options.stateFile);
  let boundPort = 0;

  // Live updates: the board is polled only while an event stream is open.
  const clients = new Set<ServerResponse>();
  let timer: NodeJS.Timeout | null = null;
  let lastSent: string | null = null;
  let polling = false;
  let pinger: NodeJS.Timeout | null = null;
  const pollBoard = async () => {
    if (polling || clients.size === 0) return;
    polling = true;
    try {
      const data = JSON.stringify(await options.board());
      if (data === lastSent) return;
      lastSent = data;
      for (const client of clients) client.write(`event: board\ndata: ${data}\n\n`);
    } catch {
      // A failed rebuild is retried on the next tick.
    } finally {
      polling = false;
    }
  };
  const stopPolling = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (pinger) clearInterval(pinger);
    pinger = null;
    lastSent = null;
  };

  const server = createServer(async (req, res) => {
    const verdict = checkRequest({ method: req.method, url: req.url, headers: req.headers }, { token, port: boundPort });
    if (!verdict.ok) {
      // Refusals say nothing about which check failed.
      req.resume();
      return reply(res, verdict.status);
    }
    const rest = (req.url ?? "").split(/[?#]/)[0].slice(token.length + 2);
    // Every api/ answer, errors included, is uncacheable.
    if (rest.startsWith("api/")) res.setHeader("cache-control", "no-store");
    if (req.method === "POST") {
      const plan = rest === "api/plan-initiative" && options.planInitiative ? options.planInitiative : null;
      const name = rest.startsWith("api/act/") ? rest.slice("api/act/".length) : "";
      if (!plan && name !== "set-auto-confirm" && !(CONTROL_ACTIONS as readonly string[]).includes(name) && !(PLUGIN_ACTIONS as readonly string[]).includes(name)) {
        req.resume();
        return reply(res, 404);
      }
      const raw = await readBody(req);
      if (raw === null) return reply(res, 413);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return reply(res, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return reply(res, 400);
      if (plan) {
        const { repo, title, phase } = body as Record<string, unknown>;
        if (typeof repo !== "string" || typeof title !== "string" || !title.trim() || (phase !== undefined && typeof phase !== "string")) return reply(res, 400);
        try {
          const result = await plan({ repo, title: title.trim(), phase: typeof phase === "string" ? phase.trim() : "" });
          void pollBoard();
          return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(result));
        } catch {
          return reply(res, 404);
        }
      }
      try {
        // The URL names the action; a body field cannot change it.
        const result = await options.act({ ...body, action: name });
        void pollBoard();
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(result));
      } catch {
        return reply(res, 404);
      }
    }
    if (req.method !== "GET") {
      req.resume();
      return reply(res, 404);
    }
    if (rest === "api/events") {
      res.writeHead(200, {
        ...securityHeaders(),
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write("retry: 3000\n\n");
      clients.add(res);
      res.on("close", () => {
        clients.delete(res);
        if (clients.size === 0) stopPolling();
      });
      if (!timer) timer = setInterval(() => void pollBoard(), options.pollMs ?? 2000);
      // A comment line keeps idle connections open through proxies and tells the page the stream is alive.
      pinger ??= setInterval(() => { for (const client of clients) client.write(": ping\n\n"); }, options.pingMs ?? 25_000);
      try {
        const data = JSON.stringify(await options.board());
        // The first board goes to this client alone; later changes go to everyone.
        res.write(`event: board\ndata: ${data}\n\n`);
        lastSent ??= data;
      } catch {
        res.end();
      }
      return;
    }
    try {
      if (rest === "api/board") {
        return reply(
          res,
          200,
          { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          JSON.stringify(await options.board()),
        );
      }
      if (rest === "api/live" && options.live) {
        return reply(
          res,
          200,
          { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          JSON.stringify(await options.live()),
        );
      }
      if ((rest === "api/coverage" || rest === "api/coverage/file") && options.coverage) {
        const params = Object.fromEntries(new URL(req.url ?? "", "http://127.0.0.1").searchParams);
        const data = await options.coverage(rest === "api/coverage" ? "summary" : "file", params);
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(data));
      }
      if (rest === "api/activity" && options.activity) {
        const who = new URL(req.url ?? "", "http://127.0.0.1").searchParams.get("who");
        const entries = await options.activity({ who: who === "you" || who === "loop" ? who : undefined, limit: 500 });
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(entries));
      }
      if (rest === "api/landed" && options.landed) {
        const params = Object.fromEntries(new URL(req.url ?? "", "http://127.0.0.1").searchParams);
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(await options.landed(params)));
      }
      if (rest === "api/targets" && options.targets) {
        const repo = new URL(req.url ?? "", "http://127.0.0.1").searchParams.get("repo") ?? "";
        const view = await options.targets(repo);
        if (!view) return reply(res, 404);
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(view));
      }
      if (rest.startsWith("api/story/") && options.story) {
        const params = Object.fromEntries(new URL(req.url ?? "", "http://127.0.0.1").searchParams);
        let id: string;
        try {
          id = decodeURIComponent(rest.slice("api/story/".length));
        } catch {
          return reply(res, 400);
        }
        const view = await options.story({ ...params, id });
        if (!view) return reply(res, 400);
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(view));
      }
      if (rest === "api/agent-log" && options.agentLog) {
        const params = Object.fromEntries(new URL(req.url ?? "", "http://127.0.0.1").searchParams);
        const view = await options.agentLog(params);
        if (!view) return reply(res, 400);
        return reply(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify(view));
      }
      if (rest.startsWith("api/")) return reply(res, 404);
      if (rest.startsWith("web/")) {
        const file = staticFile(options.webDir, rest.slice("web/".length));
        if (!file) return reply(res, 404);
        res.writeHead(200, { ...securityHeaders(), "content-type": file.type }).end(file.body);
        return;
      }
      const index = staticFile(options.webDir, "index.html");
      if (!index) return reply(res, 404);
      res.writeHead(200, { ...securityHeaders(), "content-type": index.type, "cache-control": "no-store" }).end(
        // Asset paths are written relative in the file; a deep link like story/V1 needs them under the token.
        Buffer.from(index.body.toString("utf8").replace(/(\s(?:src|href)=")web\//g, `$1/${token}/web/`)),
      );
    } catch {
      if (!res.headersSent) reply(res, 404);
      else res.destroy();
    }
  });

  try {
    boundPort = await listen(server, options.port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
    boundPort = await listen(server, 0);
  }
  if (boundPort !== options.port) savePort(options.stateFile, boundPort);

  return {
    url: `http://127.0.0.1:${boundPort}/${token}/`,
    port: boundPort,
    stop: () =>
      new Promise<void>((done) => {
        stopPolling();
        clients.clear();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
