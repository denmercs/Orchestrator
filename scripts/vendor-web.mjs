// Copies the htm + Preact standalone build into web/vendor/ and writes its licence notices.
// Run after changing the pinned htm version: node scripts/vendor-web.mjs
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const path = (p) => fileURLToPath(new URL(p, root));

// htm ships Preact inside its standalone build but not Preact's licence, so the MIT
// notice below is the standard Preact one.
const PREACT_NOTICE = `The MIT License (MIT)

Copyright (c) 2015-present Jason Miller

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

export function vendorWeb() {
  const htmDir = "node_modules/htm";
  const version = JSON.parse(readFileSync(path(`${htmDir}/package.json`), "utf8")).version;
  mkdirSync(path("web/vendor"), { recursive: true });
  copyFileSync(path(`${htmDir}/preact/standalone.module.js`), path("web/vendor/htm-preact-standalone.module.js"));
  const htmLicense = readFileSync(path(`${htmDir}/LICENSE`), "utf8").trim();
  writeFileSync(
    path("web/vendor/LICENSES.txt"),
    `htm-preact-standalone.module.js is htm ${version} (preact/standalone.module.js), which bundles Preact.\n\n` +
      `=== Preact (MIT License) ===\n\n${PREACT_NOTICE}\n` +
      `=== htm (Apache License 2.0) ===\n\n${htmLicense}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) vendorWeb();
