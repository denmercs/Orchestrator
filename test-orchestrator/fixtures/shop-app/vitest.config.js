import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["*.spec.js"], exclude: ["e2e/**", "node_modules/**"] } });
