// Jest setup file (setupFilesAfterEnv): pins the run's controls in the sandbox, once at load and again before each test.
// Plain CommonJS, because Jest loads setup files through its own module system.
const { pin } = require("./pin.cjs");

const raw = process.env.TESTORCH_CONTROLS;
if (raw) {
  const controls = JSON.parse(raw);
  pin(controls);
  beforeEach(() => {
    pin(controls);
  });
}
