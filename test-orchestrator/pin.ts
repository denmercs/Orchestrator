// Pins what makes tests vary: clock, random, time zone, locale. No imports: it also runs inside Vitest workers.

type Pinnable = { seed: number; clock: string; timeZone: string; locale: string };

const intlNames = ["DateTimeFormat", "NumberFormat", "Collator", "PluralRules", "ListFormat", "RelativeTimeFormat", "Segmenter"] as const;
const methods: [object, string][] = [
  [Number.prototype, "toLocaleString"],
  [BigInt.prototype, "toLocaleString"],
  [Date.prototype, "toLocaleString"],
  [Date.prototype, "toLocaleDateString"],
  [Date.prototype, "toLocaleTimeString"],
  [Array.prototype, "toLocaleString"],
  [String.prototype, "localeCompare"],
];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let restore: (() => void) | undefined;

// Applies the controls and returns `unpin`. Pinning again first restores the real globals, so wrappers never stack.
export function pin(controls: Pinnable): () => void {
  restore?.();
  const realDate = globalThis.Date;
  const realRandom = Math.random;
  const realTz = process.env.TZ;
  const realIntl: Record<string, unknown> = {};
  const realMethods = methods.map(([target, name]) => (target as Record<string, unknown>)[name]);
  const instant = realDate.parse(controls.clock);
  const { locale } = controls;

  process.env.TZ = controls.timeZone;
  Math.random = mulberry32(controls.seed);

  const FrozenDate = new Proxy(realDate, {
    construct: (target, args, newTarget) => (args.length === 0 ? new target(instant) : Reflect.construct(target, args, newTarget)),
    apply: () => new realDate(instant).toString(),
    get: (target, key, receiver) => (key === "now" ? () => instant : Reflect.get(target, key, receiver)),
  });
  globalThis.Date = FrozenDate;

  const intl = Intl as unknown as Record<string, unknown>;
  for (const name of intlNames) {
    const real = intl[name];
    if (typeof real !== "function") continue;
    realIntl[name] = real;
    const withLocale = (args: unknown[]) => (args[0] === undefined ? [locale, ...args.slice(1)] : args);
    intl[name] = new Proxy(real, {
      construct: (target, args, newTarget) => Reflect.construct(target, withLocale(args), newTarget),
      apply: (target, thisArg, args) => Reflect.apply(target, thisArg, withLocale(args)),
    });
  }

  methods.forEach(([target, name], index) => {
    const real = realMethods[index] as (...args: unknown[]) => unknown;
    const localeIndex = name === "localeCompare" ? 1 : 0;
    // Date's toLocale*String methods read the pinned Date's real prototype; arguments pass through untouched.
    (target as Record<string, unknown>)[name] = {
      [name](this: unknown, ...args: unknown[]) {
        if (args[localeIndex] === undefined) {
          const padded = [...args];
          while (padded.length < localeIndex) padded.push(undefined);
          padded[localeIndex] = locale;
          return real.apply(this, padded);
        }
        return real.apply(this, args);
      },
    }[name];
  });

  const unpin = () => {
    if (restore !== unpin) return;
    restore = undefined;
    globalThis.Date = realDate;
    Math.random = realRandom;
    if (realTz === undefined) delete process.env.TZ;
    else process.env.TZ = realTz;
    for (const name of Object.keys(realIntl)) intl[name] = realIntl[name];
    methods.forEach(([target, name], index) => ((target as Record<string, unknown>)[name] = realMethods[index]));
  };
  restore = unpin;
  return unpin;
}
