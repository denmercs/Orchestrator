---
name: run-the-app
description: >
  Opens the running web app in a real browser, waits for a named condition, and
  writes an evidence file with console errors, page errors, failed requests and
  a screenshot. Use when a change has a user-visible surface and you need proof
  it works in the running app, not just in tests. Not a human watch clip
  (feature-video-evidence).
---

# Run the app

Open the running app in a real browser and capture runtime evidence for one change a user can see. This is the required machine check: it records what the browser logged, what failed to load, and a screenshot.

## When to use

Use it for any change a user can see in a browser. Skip it for backend-only changes (stay on tests) and when the app repo has no Playwright: stop and say what is missing. Do not add a second browser framework.

## Find the runner and the app URL

Do it the way `feature-video-evidence` does.

1. Playwright must already be in the app repo as `playwright`, `@playwright/test` or `playwright-core`. The script loads it from there, never from the kit.
2. App URL: `baseURL` in `playwright.config.*`, then the scripts and notes in `AGENTS.md`, then env. Never guess a production URL.
3. Starting the app is your job, using the repo docs. Check the URL answers before you run the script.

## Run

Wait for an element:

```bash
node .claude/skills/run-the-app/scripts/run-the-app.mjs --url http://localhost:3000 --slug checkout-banner --wait-for "[data-ready]"
```

Drive a journey first (clicks, form fills):

```bash
node .claude/skills/run-the-app/scripts/run-the-app.mjs --url http://localhost:3000 --slug checkout-banner --journey .harness/checkout-journey.mjs
```

A journey is an ES module whose default export is `async (page, { url }) => {}`. It runs on the script's own page, so every event is captured. Wait on real conditions (`page.getByRole(...).waitFor()`), never a fixed sleep.

Other flags: `--root <dir>` (app repo, default `.`), `--timeout <ms>` (default 30000), `--allow-host <host>` (repeatable; hosts outside the allow list are blocked).

Fallback when the skill is installed globally: `~/.claude/skills/run-the-app/scripts/run-the-app.mjs`.

## Read the evidence

The script writes `.harness/evidence/run-<slug>.json` and `run-<slug>.png`, and exits 0 when `ok`, else 1. Fields:

| Field | Meaning |
|-------|---------|
| `ok`, `reason`, `step` | Verdict; `reason` and `step` name a tooling failure |
| `consoleErrors`, `pageErrors` | Console errors and uncaught page exceptions |
| `failedRequests` | Responses with status 400 or above, and failed requests |
| `blocked` | Requests the script aborted itself (host not allowed). Listed apart. Not a failure |
| `environment` | Time zone, locale, viewport, browser version. Recorded, not pinned |
| `sha`, `screenshot`, `startedAt` | Head commit, image path, start time |
| `tree` | Git tree hash of the worktree outside `.harness/`. Equals `HEAD^{tree}` once the work is committed, so it still matches after the commit that `sha` predates |

## When it fails

- **`ok: false` from console, page or request errors:** the product is wrong. Fix the product and run again. Never filter, mute or ignore the log, and never widen the allow list to hide a real request.
- **A tooling `reason`** (`step` is launch, open, wait, journey or screenshot): report "could not verify: <reason>" and stop. No retry loop.

Quote the evidence path and the `ok` value in your handoff.

## React Native on a booted simulator or emulator

Use this instead of the browser run when the change is a React Native screen. The script never drives the app: you walk the journey with a driver, and the script brackets it and captures the same evidence whichever driver you used.

### Pick the driver

- Default: the Callstack `agent-device` CLI. It drives iOS simulators and Android emulators from the shell.
- Maestro MCP: only when it is connected in this session and the repo already has Maestro flows. Reuse those flows; do not write new ones.
- Record the driver and why in `## Plan`. If neither is available, stop and report "could not verify: no driver".

### Before you start

- The app must already be running on a booted device. Installing, booting and starting simulators is not this skill's job.
- iOS works on macOS only. Elsewhere use Android.
- The device is the first booted one of that platform. Set `RUN_THE_APP_DEVICE` to choose another. Never write the device id into a file you commit.

### Begin, walk, finish

```bash
node .claude/skills/run-the-app/scripts/run-the-app.mjs --platform android --slug checkout-banner --begin
```

Then walk the journey with the driver: open the screen, tap, type, and wait on visible text or a role, never a fixed sleep. Then finish:

```bash
node .claude/skills/run-the-app/scripts/run-the-app.mjs --platform android --slug checkout-banner
```

Use `--platform ios` for a simulator. `--begin` writes `.harness/evidence/run-<slug>.begin.json` with the device clock. The finish call reads the device log since that mark and writes `run-<slug>.json` and `run-<slug>.png`. It exits 0 when `ok`, else 1. Finish without a begin call fails with `step: "begin"`.

### Read the device evidence

The file has the same keys as the web path, plus `platform`:

| Field | On a device |
|-------|-------------|
| `platform` | `android` or `ios` |
| `consoleErrors` | JS `console.error` lines from the app |
| `pageErrors` | Uncaught JS exceptions, red-box and LogBox errors, fatal exceptions |
| `failedRequests`, `blocked` | Always empty: a device log does not show requests |
| `environment` | `platform`, `os` and `model`. No device id |
| `url`, `waitFor` | `null` |

No booted device gives `ok: false`, `reason: "no device"`, `step: "device"` and exit 1. Report "could not verify: no device". Review reads that as "not run", never as a pass, so do not hand-write evidence to cover it.

`ok: false` from errors means the product is wrong: fix it and run begin, walk and finish again.

## Optional: Chrome DevTools MCP

If it is connected, use it for a performance trace or a DOM check the script does not cover. The evidence file is always the script's output; do not hand-write or replace it.

## Related

| Skill | Relationship |
|-------|--------------|
| `feature-video-evidence` | Opt-in video clip for a human to watch; this skill is the required machine check of the same journey |
