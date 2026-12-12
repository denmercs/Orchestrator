import assert from "node:assert/strict";
import { test } from "node:test";
import { TASK_NAME, parseArgs, run, taskXml } from "./harness-autosync-task.mjs";

test("parseArgs needs an action and checks its values", () => {
  assert.equal(parseArgs(["install"]).every, 30);
  assert.equal(parseArgs(["install", "--every", "15"]).every, 15);
  assert.throws(() => parseArgs([]), /install, uninstall or status/);
  assert.throws(() => parseArgs(["install", "--every", "0"]), /whole number/);
  assert.throws(() => parseArgs(["install", "--nope"]), /unknown argument/);
});

test("the task runs harness-sync sync hidden, from the repo, every 30 minutes, as the logged-on user", () => {
  const xml = taskXml({ node: "C:/Program Files/nodejs/node.exe", repo: "C:/work/Orchestrator", log: "C:/Users/me/.orchestrator/harness-sync.log", user: "PC\\me" });
  assert.match(xml, /<Interval>PT30M<\/Interval>/);
  assert.match(xml, /<Command>conhost.exe<\/Command>/);
  assert.match(xml, /<Arguments>--headless &quot;C:\\Program Files\\nodejs\\node.exe&quot; C:\\work\\Orchestrator\\scripts\\harness-sync.mjs sync --log C:\\Users\\me\\.orchestrator\\harness-sync.log<\/Arguments>/);
  assert.match(xml, /<WorkingDirectory>C:\\work\\Orchestrator<\/WorkingDirectory>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<UserId>PC\\me<\/UserId>/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
});

test("install registers the task through schtasks; uninstall removes it", () => {
  const calls = [];
  const schtasks = (args) => {
    calls.push(args);
    return "";
  };
  run({ action: "install", repo: "C:/work/Orchestrator", every: 30 }, { platform: "win32", schtasks, log: () => {} });
  assert.deepEqual(calls[0].slice(0, 4), ["/Create", "/TN", TASK_NAME, "/XML"]);
  assert.equal(calls[0].at(-1), "/F");
  run({ action: "uninstall" }, { platform: "win32", schtasks, log: () => {} });
  assert.deepEqual(calls[1], ["/Delete", "/TN", TASK_NAME, "/F"]);
});

test("on other systems it does nothing and explains", () => {
  const lines = [];
  const result = run({ action: "install" }, { platform: "darwin", schtasks: () => assert.fail("no schtasks off Windows"), log: (line) => lines.push(line) });
  assert.equal(result.skipped, true);
  assert.match(lines.join("\n"), /Task Scheduler/);
});
