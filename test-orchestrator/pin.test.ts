import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, test } from "node:test";
import { resolveControls } from "./controls.ts";
import { pin } from "./pin.ts";

let unpin: (() => void) | undefined;
afterEach(() => {
  unpin?.();
  unpin = undefined;
});

// Everything a test can read that varies between runs.
const readings = () => ({
  now: Date.now(),
  iso: new Date().toISOString(),
  hours: new Date().getHours(),
  random: [Math.random(), Math.random(), Math.random()],
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  locale: Intl.DateTimeFormat().resolvedOptions().locale,
  number: (1234.5).toLocaleString(),
  date: new Date(0).toLocaleDateString(),
});

test("two pins with the same controls give identical readings of clock, random, zone, locale and number format", () => {
  // Act: pin, read, unpin, pin again, read.
  unpin = pin(resolveControls());
  const first = readings();
  unpin();
  unpin = pin(resolveControls());
  const second = readings();

  // Assert: same readings, and they are the pinned values.
  assert.deepEqual(first, second);
  assert.equal(first.iso, "2026-01-01T00:00:00.000Z");
  assert.equal(first.now, Date.parse("2026-01-01T00:00:00.000Z"));
  assert.equal(first.hours, 0);
  assert.equal(first.zone, "UTC");
  assert.equal(first.locale, "en-US");
  assert.equal(first.number, "1,234.5");
});

test("a different seed changes only the random values", () => {
  unpin = pin(resolveControls({ seed: 1 }));
  const one = readings();
  unpin();
  unpin = pin(resolveControls({ seed: 42 }));
  const other = readings();

  assert.notDeepEqual(one.random, other.random);
  assert.deepEqual({ ...one, random: 0 }, { ...other, random: 0 });
  assert.ok(one.random.every((value) => value >= 0 && value < 1));
});

test("the clock is frozen but Date still builds dates from arguments", () => {
  unpin = pin(resolveControls());

  // Assert: the clock does not advance, and explicit arguments are untouched.
  assert.equal(Date.now(), Date.now());
  assert.equal(new Date(0).toISOString(), "1970-01-01T00:00:00.000Z");
  assert.equal(new Date("2020-05-06T07:08:09.000Z").getTime(), 1588748889000);
  assert.equal(new Date(2020, 0, 2).getDate(), 2);
  assert.equal(Date.UTC(2000, 0, 1), 946684800000);
  assert.equal(Date.parse("2000-01-01T00:00:00Z"), 946684800000);
  assert.ok(new Date() instanceof Date);
  assert.equal(typeof Date(), "string");
});

test("a Date subclass built with no arguments is still the subclass, at the pinned instant", () => {
  unpin = pin(resolveControls());
  class MyDate extends Date {
    label() {
      return "mine";
    }
  }

  // Act
  const made = new MyDate();

  // Assert: subclass methods and instanceof survive the freeze.
  assert.ok(made instanceof MyDate);
  assert.equal(made.label(), "mine");
  assert.equal(made.toISOString(), "2026-01-01T00:00:00.000Z");
});

test("a pinned zone and locale apply as defaults, and an explicit argument still wins", () => {
  unpin = pin(resolveControls({ timeZone: "Asia/Tokyo", locale: "de-DE" }));

  assert.equal(new Date().getHours(), 9);
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, "Asia/Tokyo");
  assert.equal((1234.5).toLocaleString(), "1.234,5");
  assert.equal(new Intl.NumberFormat().format(1234.5), "1.234,5");
  assert.equal((1234.5).toLocaleString("en-US"), "1,234.5");
  assert.equal(["ä", "z", "a"].sort((a, b) => a.localeCompare(b)).join(""), "aäz");
});

test("unpin restores the real clock, random, zone and locale", () => {
  const realZone = process.env.TZ;
  const realDate = Date;
  const realRandom = Math.random;
  const realNumberFormat = Intl.NumberFormat;

  // Act: pin twice without unpinning (a re-pin), then unpin once.
  pin(resolveControls());
  unpin = pin(resolveControls({ seed: 9, timeZone: "Asia/Tokyo" }));
  unpin();
  unpin = undefined;

  // Assert: the originals are back, not an earlier wrapper.
  assert.equal(Date, realDate);
  assert.equal(Math.random, realRandom);
  assert.equal(Intl.NumberFormat, realNumberFormat);
  assert.equal(process.env.TZ, realZone);
  assert.ok(Math.abs(Date.now() - realDate.now()) < 5000);
});

test("a Date swapped in between two pins survives the second pin and its unpin, while random is re-seeded", () => {
  const trueDate = Date;
  const trueRandom = Math.random;
  unpin = pin(resolveControls({ seed: 7 }));
  const freshSequence = [Math.random(), Math.random(), Math.random()];

  // Arrange: a stand-in Date, as fake timers install, whose clock differs from the pinned instant.
  const standInInstant = Date.parse("2030-06-15T12:00:00.000Z");
  const Base = Date;
  class StandInDate extends Base {
    static now() {
      return standInInstant;
    }
  }
  try {
    globalThis.Date = StandInDate as unknown as DateConstructor;

    // Act: pin again, then unpin.
    const second = pin(resolveControls({ seed: 7 }));
    unpin = second;
    const during = { sameDate: Date === StandInDate, now: Date.now(), random: [Math.random(), Math.random(), Math.random()] };
    second();
    unpin = undefined;

    // Assert: the stand-in stayed through the re-pin and the unpin, and random was re-seeded.
    assert.equal(during.sameDate, true);
    assert.equal(during.now, standInInstant);
    assert.notEqual(during.now, Date.parse("2026-01-01T00:00:00.000Z"));
    assert.deepEqual(during.random, freshSequence);
    assert.equal(Date, StandInDate);
    assert.equal(Math.random, trueRandom);
  } finally {
    // Cleanup: always put back the true Date, even when an assertion above failed, then drop any pin still held.
    globalThis.Date = trueDate;
    unpin?.();
    unpin = undefined;
    globalThis.Date = trueDate;
  }
});

test("the pinned clock comes back once the earlier frozen Date is put back, and one unpin restores the real Date", () => {
  const trueDate = Date;
  unpin = pin(resolveControls());
  const earlierFrozen = Date;

  // Arrange: fake timers swap in a stand-in Date, and a re-pin leaves it alone.
  const Base = Date;
  class StandInDate extends Base {
    static now() {
      return Date.parse("2030-06-15T12:00:00.000Z");
    }
  }
  try {
    globalThis.Date = StandInDate as unknown as DateConstructor;
    unpin = pin(resolveControls());

    // Act: `useRealTimers` hands back the earlier frozen Date, then the next pin runs.
    globalThis.Date = earlierFrozen;
    unpin = pin(resolveControls());
    const during = { iso: new Date().toISOString(), now: Date.now() };
    const wrapped = Date !== trueDate;
    unpin();
    unpin = undefined;

    // Assert: the clock reads the pinned instant again, and one unpin leaves no frozen wrapper behind.
    assert.equal(during.iso, "2026-01-01T00:00:00.000Z");
    assert.equal(during.now, Date.parse("2026-01-01T00:00:00.000Z"));
    assert.equal(wrapped, true);
    assert.equal(Date, trueDate);
    assert.ok(Math.abs(Date.now() - trueDate.now()) < 5000);
  } finally {
    // Cleanup: always put back the true Date, even when an assertion above failed, then drop any pin still held.
    globalThis.Date = trueDate;
    unpin?.();
    unpin = undefined;
    globalThis.Date = trueDate;
  }
});

// A pin.cjs with no history, as in a Jest sandbox where config-level fake timers already swapped Date before the setup file ran.
// This is the one place `createRequire`/`require` is used despite the testing guidelines: an ESM `import` cannot reload
// pin.cjs with empty module state, and empty state is exactly what these tests need.
const freshPin = (): typeof pin => {
  const require = createRequire(import.meta.url);
  const path = require.resolve("./pin.cjs");
  delete require.cache[path];
  return require("./pin.cjs").pin;
};

// A stand-in for the Date that @sinonjs/fake-timers installs: a Date subclass carrying a `clock` object.
const fakeTimersDate = (instant: number) => {
  const Base = Date;
  class FakeDate extends Base {
    static clock = { now: instant };
    static now() {
      return instant;
    }
  }
  return FakeDate as unknown as DateConstructor;
};

test("a fake-timers Date present at the first pin is left alone through pin, re-pin and unpin, while random is seeded", () => {
  const trueDate = Date;
  const instant = Date.parse("2030-06-15T12:00:00.000Z");
  const FakeDate = fakeTimersDate(instant);
  try {
    // Arrange: the random value a seed of 7 produces, read through a separate fresh pin, then the fake Date installed.
    const unseed = freshPin()(resolveControls({ seed: 7 }));
    const expectedRandom = Math.random();
    unseed();
    globalThis.Date = FakeDate;
    const freshPinFn = freshPin();

    // Act: pin, re-pin, read, unpin.
    freshPinFn(resolveControls({ seed: 7 }));
    const second = freshPinFn(resolveControls({ seed: 7 }));
    const during = { sameDate: Date === FakeDate, now: Date.now(), random: Math.random() };
    second();

    // Assert: the fake Date was never wrapped and still tells its own time; random was seeded.
    assert.equal(during.sameDate, true);
    assert.equal(during.now, instant);
    assert.equal(during.random, expectedRandom);
    assert.equal(Date, FakeDate);
  } finally {
    globalThis.Date = trueDate;
  }
});

test("the true Date put back after a fake first pin is pinned, and one unpin restores it", () => {
  const trueDate = Date;
  const FakeDate = fakeTimersDate(Date.parse("2030-06-15T12:00:00.000Z"));
  try {
    // Arrange: a fresh pin whose first pin meets the fake Date.
    globalThis.Date = FakeDate;
    const freshPinFn = freshPin();
    freshPinFn(resolveControls());

    // Act: `useRealTimers` puts the true Date back, then the next pin runs.
    globalThis.Date = trueDate;
    const unpinAgain = freshPinFn(resolveControls());
    const during = { iso: new Date().toISOString(), wrapped: Date !== trueDate };
    unpinAgain();

    // Assert: the clock was frozen at the pinned instant, and the true Date is back after one unpin.
    assert.equal(during.iso, "2026-01-01T00:00:00.000Z");
    assert.equal(during.wrapped, true);
    assert.equal(Date, trueDate);
  } finally {
    globalThis.Date = trueDate;
  }
});
