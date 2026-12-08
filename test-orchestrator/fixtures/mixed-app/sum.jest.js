const { add } = require("./sum.js");

test("jest adds", () => {
  expect(add(2, 3)).toBe(5);
});
