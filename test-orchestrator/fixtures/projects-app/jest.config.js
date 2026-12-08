// Inline projects take their rootDir from the config's folder; pin it so a wrapper config elsewhere still finds the specs.
module.exports = {
  projects: [
    { displayName: "a", rootDir: __dirname, testEnvironment: "node", testMatch: ["**/a/*.jest.js"] },
    { displayName: "b", rootDir: __dirname, testEnvironment: "node", testMatch: ["**/b/*.jest.js"] },
  ],
};
