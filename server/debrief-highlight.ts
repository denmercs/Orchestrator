// highlightLines (see CONTEXT.md, "Debrief renderer"): per-line HTML for the code reader. A small
// hand-written scanner for TS/JS; any other path comes back escaped and plain. Regex literals are not
// recognised, so a quote or backtick inside one starts a string (a backtick runs to the end of the file).
// A span that runs past a line end is closed and reopened on the next line, so every line stands alone.

const HIGHLIGHTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const KEYWORDS = new Set(
  (
    "abstract as async await break case catch class const continue debugger default delete do else enum export " +
    "extends false finally for from function if implements import in instanceof interface let new null of private " +
    "protected public readonly return static super switch this throw true try type typeof undefined var void while yield"
  ).split(" "),
);

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ESCAPES[c]);

export const isHighlighted = (path: string): boolean => HIGHLIGHTED.test(path);

export function highlightLines(text: string, path: string, isDefined: (name: string) => boolean): string[] {
  if (!isHighlighted(path)) return text.split("\n").map(esc);

  const lines: string[] = [];
  let line = "";
  // Emits text inside a span of one class, splitting at newlines so no span crosses a line.
  const span = (cls: string, raw: string) => {
    raw.split("\n").forEach((part, i) => {
      if (i > 0) {
        lines.push(line);
        line = "";
      }
      if (part) line += `<span class="${cls}">${esc(part)}</span>`;
    });
  };
  const plain = (raw: string) => {
    raw.split("\n").forEach((part, i) => {
      if (i > 0) {
        lines.push(line);
        line = "";
      }
      line += esc(part);
    });
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    let end = i + 1;
    if (ch === "/" && next === "/") {
      end = text.indexOf("\n", i);
      if (end < 0) end = text.length;
      span("c", text.slice(i, end));
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      end = close < 0 ? text.length : close + 2;
      span("c", text.slice(i, end));
    } else if (ch === '"' || ch === "'" || ch === "`") {
      while (end < text.length && text[end] !== ch) {
        if (text[end] === "\\") end++;
        // A plain quote string ends at the line end; only a template runs on.
        else if (ch !== "`" && text[end] === "\n") break;
        end++;
      }
      end = Math.min(end + (text[end] === ch ? 1 : 0), text.length);
      span("s", text.slice(i, end));
    } else if (/[0-9]/.test(ch)) {
      while (end < text.length && /[0-9a-zA-Z_.]/.test(text[end])) end++;
      span("n", text.slice(i, end));
    } else if (/[A-Za-z_$]/.test(ch)) {
      while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end++;
      const word = text.slice(i, end);
      if (KEYWORDS.has(word)) span("k", word);
      else line += `<span class="sym${isDefined(word) ? " def" : ""}" data-sym="${esc(word)}">${word}</span>`;
    } else plain(ch);
    i = end;
  }
  lines.push(line);
  return lines;
}
