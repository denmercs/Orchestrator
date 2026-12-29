// Picks the lines of command output worth showing a step agent: failing tests with their assertion,
// then the run summary. Self-contained (no imports, no module helpers) because `briefScript` embeds
// its source in the standalone `.harness/bin/brief` script.
export function pickLines(output: string, max = 80): string[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const keep = ["location", "error", "expected", "actual", "operator"];
  const picked: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const failure = /^(\s*)not ok \d+ - /.exec(lines[i]);
    if (!failure) continue;
    const subtest = i - 1;
    const pad = `${failure[1]}  `;
    if (lines[i + 1] !== `${pad}---`) continue;
    const fields: { key: string; lines: string[] }[] = [];
    let j = i + 2;
    for (; j < lines.length && lines[j] !== `${pad}...`; j++) {
      const key = lines[j].startsWith(pad) ? /^(\w+):/.exec(lines[j].slice(pad.length)) : null;
      if (key) fields.push({ key: key[1], lines: [lines[j]] });
      else if (fields.length > 0) fields[fields.length - 1].lines.push(lines[j]);
    }
    i = j;
    if (fields.some((f) => f.key === "failureType" && f.lines[0].includes("subtestsFailed"))) continue;
    // A file that crashes on load has `exitCode` and only `error: 'test failed'`; the cause is in the
    // `# ` comments node prints just before its `# Subtest:` line.
    const comment = `${failure[1]}# `;
    if (fields.some((f) => f.key === "exitCode") && lines[subtest]?.startsWith(`${comment}Subtest: `)) {
      let from = subtest;
      while (from > 0 && lines[from - 1].startsWith(comment) && !lines[from - 1].startsWith(`${comment}Subtest: `)) from--;
      picked.push(...lines.slice(from, subtest).filter((line) => !/^\s*#\s+at /.test(line)));
    }
    picked.push(failure.input);
    for (const f of fields) if (keep.includes(f.key)) picked.push(...f.lines);
  }

  const failingTests = lines.indexOf("✖ failing tests:");
  if (failingTests >= 0) {
    let end = lines.length;
    while (end > failingTests && lines[end - 1].trim() === "") end--;
    picked.push(...lines.slice(failingTests, end).filter((line) => !/^\s+at /.test(line)));
  }

  let start = lines.length;
  while (start > 0 && /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) /.test(lines[start - 1])) start--;
  const summary = lines.slice(start);
  if (failingTests >= 0) summary.push(...lines.slice(0, failingTests).filter((line) => line.startsWith("ℹ ")));

  if (picked.length + summary.length === 0) return lines.slice(-max);
  if (picked.length + summary.length <= max) return [...picked, ...summary];
  const room = Math.max(0, max - summary.length - 1);
  return [...picked.slice(0, room), ...summary, `… ${picked.length - room} more lines in the log`].slice(-max);
}

// How `brief` starts its command. Self-contained (no imports) because `briefScript` embeds its source.
// On Windows `npm` is `npm.cmd`, which Node can only start through a shell, so the arguments are joined
// into one command line. Each argument is quoted the MSVCRT way (which node and npm parse), then every
// cmd.exe metacharacter is caret-escaped, so cmd never sees an operator or a quote toggle inside an
// argument (the cross-spawn approach). A `.cmd`/`.bat` shim re-parses its arguments through cmd a second
// time, so for those the carets are doubled. `resolve` maps a bare command name to the file cmd would
// run (PATH and PATHEXT), so the shim check sees `npm.cmd` for `npm`.
export function spawnPlan(
  args: string[],
  platform: string,
  resolve: (command: string) => string = (command) => command,
): { command: string; args: string[]; shell: boolean } {
  if (args.length === 1 && args[0].includes(" ")) return { command: args[0], args: [], shell: true };
  if (platform !== "win32") return { command: args[0], args: args.slice(1), shell: false };
  const escapeMeta = (text: string) => text.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");
  const shim = /\.(cmd|bat)$/i.test(resolve(args[0]));
  const escapeArg = (arg: string) => {
    const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    return shim ? escapeMeta(escapeMeta(quoted)) : escapeMeta(quoted);
  };
  // The command itself is plain-quoted when it needs it: a caret-escaped space still splits a path for cmd.
  const file = /[()\][%!^"`<>&|;,\s*?]/.test(args[0]) ? `"${args[0]}"` : args[0];
  return { command: [file, ...args.slice(1).map(escapeArg)].join(" "), args: [], shell: true };
}

// The runner half of `.harness/bin/brief`. Plain JS kept as a string so it ships inside the script.
// Dynamic `import()` works whether the host repo's package.json makes the script CommonJS or ESM.
const RUNNER = `(async () => {
  const { spawn } = await import("node:child_process");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("usage: brief <command…>");
    process.exit(2);
  }
  const stdio = ["ignore", "pipe", "pipe"];
  // The file cmd.exe would run for a bare command name: PATH order, each PATHEXT extension.
  const resolve = (command) => {
    if (/[\\\\/]/.test(command)) return command;
    const exts = ["", ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")];
    for (const dir of (process.env.PATH || "").split(path.delimiter)) {
      for (const ext of exts) {
        const file = path.join(dir, command + ext);
        if (dir && ext !== "" && fs.existsSync(file)) return file;
      }
    }
    return command;
  };
  const plan = spawnPlan(args, process.platform, resolve);
  const child = spawn(plan.command, plan.args, { shell: plan.shell, stdio });
  // A marker per brief process says a run is going, so a long test suite doesn't read as idle.
  const logs = path.resolve(path.dirname(process.argv[1]), "..", "logs");
  const marker = path.join(logs, STEP + "-" + process.pid + ".running");
  const unmark = () => {
    try {
      fs.rmSync(marker, { force: true });
    } catch {}
  };
  try {
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  } catch {}
  process.on("exit", unmark);
  for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
    process.on(signal, () => {
      child.kill(signal);
      process.exit(code);
    });
  }
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => {
    child.on("error", (error) => {
      output += error.message + "\\n";
      resolve(127);
    });
    child.on("close", (exit) => resolve(exit ?? 1));
  });

  unmark();
  fs.mkdirSync(logs, { recursive: true });
  const file = STEP + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".log";
  fs.writeFileSync(path.join(logs, file), output);
  const old = fs
    .readdirSync(logs)
    .filter((name) => name.endsWith(".log"))
    .map((name) => ({ name, mtime: fs.statSync(path.join(logs, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(20);
  for (const log of old) fs.rmSync(path.join(logs, log.name), { force: true });

  const lines = output.split("\\n");
  if (lines[lines.length - 1] === "") lines.pop();
  console.log("brief: exit " + code + " · " + lines.length + " lines · full log .harness/logs/" + file);
  for (const line of pickLines(output)) console.log(line);
  process.exit(code);
})();
`;

// The standalone `.harness/bin/brief` script for one step: shebang, the picker's own source, the runner.
export function briefScript(step: string): string {
  return `#!/usr/bin/env node\nconst STEP = ${JSON.stringify(step)};\n${pickLines.toString()}\n${spawnPlan.toString()}\n${RUNNER}`;
}
