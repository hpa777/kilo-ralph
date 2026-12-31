import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    coverage: {
      provider: "v8",
      include: ["src/core/**/*.ts"],
      reporter: ["text", "lcov"],
      thresholds: {
        statements: 80,
        branches: 80,
        functions: 80,
        lines: 80,
      },
    },
  },
})
