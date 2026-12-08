import ts from "typescript";

export const MODULE = "<module>";

export type FunctionRange = { name: string; start: number; end: number };

/** Named functions in a source file, with 1-based inclusive line ranges. */
export function functionsIn(file: string, text: string): FunctionRange[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: FunctionRange[] = [];
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const nameOf = (node: ts.Node): string | undefined => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) &&
      node.name
    ) {
      return node.name.getText(sf);
    }
    if (ts.isConstructorDeclaration(node)) return "constructor";
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (ts.isFunctionExpression(node) && node.name) return node.name.text;
      const p = node.parent;
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
      if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText(sf);
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = p.left.getText(sf);
        return left.split(".").pop();
      }
    }
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    const name = nameOf(node);
    if (name) out.push({ name, start: line(node.getStart(sf)), end: line(node.getEnd()) });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * The innermost function around each changed line, with its current range. Lines outside any function give
 * `<module>`, ranged over those lines.
 */
export function changedRanges(lines: number[], fns: FunctionRange[]): FunctionRange[] {
  const found = new Map<string, FunctionRange>();
  for (const l of lines) {
    const best = innermost(l, fns);
    if (best) found.set(best.name, best);
    else {
      const m = found.get(MODULE);
      found.set(MODULE, { name: MODULE, start: Math.min(m?.start ?? l, l), end: Math.max(m?.end ?? l, l) });
    }
  }
  return [...found.values()];
}

/** The smallest function range holding the line, or undefined when no function does. */
export function innermost(line: number, fns: FunctionRange[]): FunctionRange | undefined {
  let best: FunctionRange | undefined;
  for (const f of fns) {
    if (line < f.start || line > f.end) continue;
    if (!best || f.end - f.start < best.end - best.start) best = f;
  }
  return best;
}

/** Distinct innermost function names for the changed lines; lines outside any function give <module>. */
export function changedFunctions(lines: number[], fns: FunctionRange[]): string[] {
  return changedRanges(lines, fns).map((f) => f.name);
}
