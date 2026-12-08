// With `shell: true` on Windows Node joins the args unquoted, so an arg with a space (a temp dir, a test path) would split,
// and one with a cmd metacharacter (a `^name$` test pattern) would be altered or run as a command.
export const quoteForShell = (args: string[], platform: string): string[] =>
  platform === "win32" ? args.map((arg) => (/[\s"^&|<>()%!]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg)) : args;

// Leaves room under cmd.exe's 8,191-char cap for the `npx`/node paths and the `.cmd` shim re-expansion.
export const commandLineBudget = 6000;

export const fitsCommandLine = (args: string[]): boolean => quoteForShell(args, "win32").join(" ").length <= commandLineBudget;
