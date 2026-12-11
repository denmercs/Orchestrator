import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inStock, label } from "./stock.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".map": "application/json" };
const allowed = new Set(["/", "/index.html", "/app.js", "/price.js", "/dist/app.js", "/dist/app.js.map"]);

// A dependency-free static server: it serves the app's own files by URL path, as a plain static host would.
createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (path === "/api/stock") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ inStock: inStock("sku-1") }));
    return;
  }
  if (path === "/api/label") {
    response.writeHead(200, { "content-type": "text/plain" }).end(label("sku-1"));
    return;
  }
  if (!allowed.has(path)) {
    response.writeHead(404).end("not found");
    return;
  }
  const file = path === "/" ? "index.html" : path.slice(1);
  response.writeHead(200, { "content-type": types[extname(file)] });
  response.end(await readFile(join(root, file)));
}).listen(Number(process.env.PORT ?? 4173), "127.0.0.1");
