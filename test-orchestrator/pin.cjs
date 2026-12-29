// Pins what makes tests vary: clock, random, time zone, locale. Plain CommonJS with no imports: it runs inside Vitest workers and Jest sandboxes.

const intlNames = ["DateTimeFormat", "NumberFormat", "Collator", "PluralRules", "ListFormat", "RelativeTimeFormat", "Segmenter"];
const methods = [
  [Number.prototype, "toLocaleString"],
  [BigInt.prototype, "toLocaleString"],
  [Date.prototype, "toLocaleString"],
  [Date.prototype, "toLocaleDateString"],
  [Date.prototype, "toLocaleTimeString"],
  [Array.prototype, "toLocaleString"],
  [String.prototype, "localeCompare"],
];

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let restore;
// The real Date found underneath our wrappers, and every frozen Date we installed. Any other Date (fake timers) is not ours.
let baseDate;
const frozenDates = new WeakSet();
const owns = (date) => date === baseDate || frozenDates.has(date);
// Fake timers (@sinonjs/fake-timers, under Jest and Vitest) mark their Date with a `clock` object. One met before any real Date was seen is the spec runner's, not ours.
const isFakeDate = (date) => typeof date?.clock === "object" && date.clock !== null;

// Applies the controls and returns `unpin`. Pinning again first restores the real globals, except a Date it did not install (a spec's fake timers), so wrappers never stack.
function pin(controls) {
  restore?.();
  baseDate ??= isFakeDate(globalThis.Date) ? undefined : globalThis.Date;
  const ownsDate = owns(globalThis.Date);
  const realRandom = Math.random;
  const realTz = process.env.TZ;
  const realIntl = {};
  const realMethods = methods.map(([target, name]) => target[name]);
  const instant = (baseDate ?? globalThis.Date).parse(controls.clock);
  const { locale } = controls;

  process.env.TZ = controls.timeZone;
  Math.random = mulberry32(controls.seed);

  if (baseDate && ownsDate) {
    const FrozenDate = new Proxy(baseDate, {
      construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [instant] : args, newTarget),
      apply: () => new baseDate(instant).toString(),
      get: (target, key, receiver) => (key === "now" ? () => instant : Reflect.get(target, key, receiver)),
    });
    frozenDates.add(FrozenDate);
    globalThis.Date = FrozenDate;
  }

  const intl = Intl;
  for (const name of intlNames) {
    const real = intl[name];
    if (typeof real !== "function") continue;
    realIntl[name] = real;
    const withLocale = (args) => (args[0] === undefined ? [locale, ...args.slice(1)] : args);
    intl[name] = new Proxy(real, {
      construct: (target, args, newTarget) => Reflect.construct(target, withLocale(args), newTarget),
      apply: (target, thisArg, args) => Reflect.apply(target, thisArg, withLocale(args)),
    });
  }

  methods.forEach(([target, name], index) => {
    const real = realMethods[index];
    const localeIndex = name === "localeCompare" ? 1 : 0;
    // Date's toLocale*String methods read the pinned Date's real prototype; arguments pass through untouched.
    target[name] = {
      [name](...args) {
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
    if (owns(globalThis.Date)) globalThis.Date = baseDate;
    Math.random = realRandom;
    if (realTz === undefined) delete process.env.TZ;
    else process.env.TZ = realTz;
    for (const name of Object.keys(realIntl)) intl[name] = realIntl[name];
    methods.forEach(([target, name], index) => { (target[name] = realMethods[index]); });
  };
  restore = unpin;
  return unpin;
}

exports.pin = pin;
