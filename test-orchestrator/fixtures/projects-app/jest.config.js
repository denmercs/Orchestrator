// Project a is inline (its rootDir is pinned so a wrapper config elsewhere still finds the specs); project b is a string entry with its own config.
module.exports = {
  projects: [{ displayName: "a", rootDir: __dirname, testEnvironment: "node", testMatch: ["**/a/*.jest.js"] }, "<rootDir>/b"],
};
