// A fake agent CLI for tests. It takes the argv a real CLI row builds (flags, then the prompt as the last
// argument), so it can stand in for any row of AGENT_CLIS.
//   - prints the argv it got, so a test can read it from the step log
//   - a loop step prompt ("Plan|Implement|Review for story S1 — ...") acts as that step in `.harness/state.md`:
//       Plan       writes ## Plan and ## Cycles, leaves the plan unapproved (`plan-running`)
//       Implement  ticks its cycle (or every cycle), edits src/feature.txt, writes `implement-done`
//       Review     writes an empty ## Review findings, ## Preview, .harness/pr-body.md, `review-done`
//   - "Approved. Go ahead." (the approve message) writes `plan-done`
//   - prompt contains "FAIL"  -> writes "boom" to stderr, exits 1
//   - prompt contains "SLOW"  -> stays alive 1.5s, then exits 0
//   - prompt contains "WRITE <file>" -> writes that file under cwd
//   - otherwise exits 0
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const prompt = argv[argv.length - 1] ?? "";
console.log(`argv: ${JSON.stringify(argv)}`);

const stateFile = path.join(process.cwd(), ".harness", "state.md");
const readState = () => (existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "");
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Replaces the body of `## <heading>` (appends the section when it is missing).
function setSection(state, heading, body) {
  const re = new RegExp(`^##\\s+${escapeRe(heading)}\\s*\\n[\\s\\S]*?(?=^##\\s|(?![\\s\\S]))`, "m");
  const section = `## ${heading}\n${body.trim()}\n\n`;
  return re.test(state) ? state.replace(re, section) : `${state.trimEnd()}\n\n${section}`;
}
const save = (state) => {
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, state);
};

const PLAN = `Add one file.

**Files:**
- \`src/feature.txt\` (new)

**Calls:**
- none

**Commands:**
- \`node --version\`

**Out of scope:**
- nothing else`;
const CYCLES = `- [ ] Cycle 1 — Write the file: a test for it → the file
- [ ] Cycle 2 — Extend the file: a test for it → one more line`;

const step = /^(Plan|Implement|Review)(?: cycle (\d+))? for story \S+ — /m.exec(prompt);
if (prompt.includes("Approved. Go ahead.")) {
  save(setSection(readState(), "Status", "plan-done"));
  process.exit(0);
} else if (step) {
  let state = readState();
  if (step[1] === "Plan") {
    state = setSection(state, "Plan", PLAN);
    state = setSection(state, "Cycles", CYCLES);
    state = setSection(state, "Status", "plan-running");
  } else if (step[1] === "Implement") {
    // A cycle agent ticks its own cycle; the parent (no cycle in its head) ticks them all.
    state = state.replace(/^(\s*[-*]\s*)\[ \](\s*Cycle (\d+))/gm, (all, head, tail, number) =>
      !step[2] || step[2] === number ? `${head}[x]${tail}` : all,
    );
    mkdirSync(path.join(process.cwd(), "src"), { recursive: true });
    appendFileSync(path.join(process.cwd(), "src", "feature.txt"), `cycle ${step[2] ?? "all"}\n`);
    state = setSection(state, "Evidence", "- `node --version`: fail -> pass");
    state = setSection(state, "Status", "implement-done\nAdd the feature file");
  } else {
    state = setSection(state, "Review findings", "none");
    state = setSection(state, "Preview", "none — no UI");
    writeFileSync(path.join(process.cwd(), ".harness", "pr-body.md"), "Purpose: a fake story.\n");
    state = setSection(state, "Status", "review-done");
  }
  save(state);
  process.exit(0);
}

if (prompt.includes("FAIL")) {
  console.error("boom");
  process.exit(1);
}
const write = /WRITE (\S+)/.exec(prompt);
if (write) writeFileSync(path.join(process.cwd(), write[1]), "done\n");
if (prompt.includes("SLOW")) setTimeout(() => process.exit(0), 1500);
else process.exit(0);
