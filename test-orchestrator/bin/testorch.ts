#!/usr/bin/env node
// Bin entry: always runs, unlike cli.ts, whose direct-run check fails behind npm's bin symlinks.
import { main } from "../cli.ts";

await main();
