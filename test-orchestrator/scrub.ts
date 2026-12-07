// Secrets never reach a Summary: env values under secret-looking names, plus well-known token shapes.
const secretName = /TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|CREDENTIAL/i;
const minLength = 6;
const shapes = [
  /github_pat_[A-Za-z0-9_]+/g,
  /ghp_[A-Za-z0-9]+/g,
  /sk-[A-Za-z0-9_-]+/g,
  /xox[abp]-[A-Za-z0-9-]+/g,
  /AKIA[A-Z0-9]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/g,
];
const redacted = "[redacted]";

export function scrubber(env: Record<string, string | undefined>): (text: string) => string {
  // Longest first, so a secret that contains another is replaced whole.
  const values = Object.entries(env)
    .filter(([name, value]) => secretName.test(name) && (value?.length ?? 0) >= minLength)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
  return (text) => {
    // Shapes first: a Bearer header goes whole even when its token is also an env value.
    const shaped = shapes.reduce((out, shape) => out.replace(shape, redacted), text);
    return values.reduce((out, value) => out.split(value).join(redacted), shaped);
  };
}
