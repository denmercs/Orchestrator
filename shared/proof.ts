export type Proof = { kind: "run"; cmd: string; expect: string } | { kind: "exempt"; why: string } | { kind: "missing" };

// Local copy of the section reader: a pure parser must not load story-method.ts and its plugin runtime.
function proofSection(state: string): string {
  return /^##\s+Proof\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(state)?.[1] ?? "";
}

/** Parse the `## Proof` section of a state.md text: a `**Run:**` and `**Expect:**` pair, or an `**Exempt:**` line. */
export function proofOf(state: string): Proof {
  const section = proofSection(state);
  const why = /^[ \t]*\*\*Exempt:\*\*[ \t]*(\S.*?)[ \t]*$/m.exec(section)?.[1];
  if (why) return { kind: "exempt", why };
  const cmd = /^[ \t]*\*\*Run:\*\*[ \t]*`([^`\n]+)`/m.exec(section)?.[1].trim();
  const expect = /^[ \t]*\*\*Expect:\*\*[ \t]*(\S.*?)[ \t]*$/m.exec(section)?.[1];
  if (cmd && expect) return { kind: "run", cmd, expect };
  return { kind: "missing" };
}
