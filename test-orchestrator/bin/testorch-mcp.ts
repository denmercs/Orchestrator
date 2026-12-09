#!/usr/bin/env node
// Bin entry: always runs, unlike mcp.ts, whose direct-run check fails behind npm's bin symlinks.
import { main } from "../mcp.ts";

await main();
