import fc from "fast-check";
import { expect, test } from "vitest";

// Fails for any number of 500 or more. With endOnFailure the first failing value is reported without shrinking,
// so which counterexample shows up depends on the seed.
test("every generated number is below 500", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 1000000 }), (n) => {
      expect(n).toBeLessThan(500);
    }),
    { endOnFailure: true },
  );
});
