export type Proof = { kind: "run"; cmd: string; expect: string } | { kind: "exempt"; why: string } | { kind: "missing" };

// Local copy of the section reader: a pure parser must not load story-method.ts and its plugin runtime.
// Lines inside a fenced code block are blanked first, so a format example in the plan is not read as the section.
function proofSection(state: string): string {
  let fenced = false;
  const text = state
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return "";
      }
      return fenced ? "" : line;
    })
    .join("\n");
  return /^##\s+Proof\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(text)?.[1] ?? "";
}

/** Parse the `## Proof` section of a state.md text: a `**Run:**` and `**Expect:**` pair, or an `**Exempt:**` line. */
export function proofOf(state: string): Proof {
  const section = proofSection(state);
  const why = /^[ \t]*\*\*Exempt:\*\*[ \t]*(\S.*?)[ \t]*$/m.exec(section)?.[1];
  if (why) return { kind: "exempt", why };
  const cmd = /^[ \t]*\*\*Run:\*\*[ \t]*`([^`\n]+)`/m.exec(section)?.[1].trim();
  const raw = /^[ \t]*\*\*Expect:\*\*[ \t]*(\S.*?)[ \t]*$/m.exec(section)?.[1];
  // One surrounding backtick pair is markdown, not output.
  const expect = raw?.replace(/^`([^`]+)`$/, "$1");
  if (cmd && expect) return { kind: "run", cmd, expect };
  return { kind: "missing" };
}
