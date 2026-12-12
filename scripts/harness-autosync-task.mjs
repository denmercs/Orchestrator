// Registers a Windows Task Scheduler task that runs `harness-sync.mjs sync` every 30 minutes, so .harness is
// backed up without anyone running it:
//   node scripts/harness-autosync-task.mjs install [--repo DIR] [--every MINUTES]
//   node scripts/harness-autosync-task.mjs uninstall
//   node scripts/harness-autosync-task.mjs status
//
// The task runs as you, only while you are logged on, with no stored password, and starts in the repo folder so
// the sync finds its .harness and project name there. It runs hidden (conhost --headless) and appends to
// ~/.orchestrator/harness-sync.log. --repo defaults to the checkout this script is in. On other systems it does
// nothing and says so.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const TASK_NAME = "OrchestratorHarnessSync";
export const DEFAULT_EVERY_MINUTES = 30;

export function parseArgs(argv) {
  const opts = { action: undefined, repo: resolve(dirname(fileURLToPath(import.meta.url)), ".."), every: DEFAULT_EVERY_MINUTES };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "install" || arg === "uninstall" || arg === "status") opts.action = arg;
    else if (arg === "--repo" || arg === "--every") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      if (arg === "--repo") opts.repo = resolve(value);
      else {
        opts.every = Number(value);
        if (!Number.isInteger(opts.every) || opts.every < 1) throw new Error("--every needs a whole number of minutes");
      }
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.action) throw new Error("say install, uninstall or status");
  return opts;
}

const xmlEscape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const quote = (arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
const win = (path) => path.replace(/\//g, "\\");

// The task definition. A time trigger repeating every `every` minutes, indefinitely; a run still going when the next
// is due is skipped; one missed while asleep runs when the machine wakes.
export function taskXml({ node, repo, log, user, every = DEFAULT_EVERY_MINUTES, start = new Date() }) {
  const args = ["--headless", node, join(repo, "scripts", "harness-sync.mjs"), "sync", "--log", log].map(win).map(quote).join(" ");
  const boundary = new Date(start.getTime() - start.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Backs up the Orchestrator .harness state to the private state repo (scripts/harness-sync.mjs sync).</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT${every}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${boundary}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <ExecutionTimeLimit>PT15M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
      <WorkingDirectory>${xmlEscape(win(repo))}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function currentUser() {
  const domain = process.env.USERDOMAIN;
  const name = process.env.USERNAME ?? userInfo().username;
  return domain ? `${domain}\\${name}` : name;
}

export function run(opts, { platform = process.platform, schtasks = (args) => execFileSync("schtasks", args, { encoding: "utf8" }), log = console.log } = {}) {
  if (platform !== "win32") {
    log(`The scheduled harness sync uses Windows Task Scheduler; nothing to ${opts.action} on ${platform}.`);
    log("Elsewhere, schedule `node scripts/harness-sync.mjs sync` yourself (cron or launchd) from the repo folder.");
    return { skipped: true };
  }
  if (opts.action === "uninstall") {
    try {
      schtasks(["/Delete", "/TN", TASK_NAME, "/F"]);
      log(`removed the ${TASK_NAME} task`);
    } catch {
      log(`no ${TASK_NAME} task to remove`);
    }
    return { skipped: false };
  }
  if (opts.action === "status") {
    log(schtasks(["/Query", "/TN", TASK_NAME, "/V", "/FO", "LIST"]).trim());
    return { skipped: false };
  }
  const log_ = join(homedir(), ".orchestrator", "harness-sync.log");
  const xml = taskXml({ node: process.execPath, repo: opts.repo, log: log_, user: currentUser(), every: opts.every });
  const dir = mkdtempSync(join(tmpdir(), "harness-task-"));
  try {
    const file = join(dir, "task.xml");
    // schtasks reads the definition reliably only as UTF-16 with a byte order mark.
    writeFileSync(file, Buffer.from(`﻿${xml}`, "utf16le"));
    schtasks(["/Create", "/TN", TASK_NAME, "/XML", file, "/F"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  log(`installed ${TASK_NAME}: harness-sync.mjs sync in ${opts.repo} every ${opts.every} minutes; log ${log_}`);
  return { skipped: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
