import { defineConfig } from "tsup"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.mjs",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  sourcemap: true,
  splitting: false,
  clean: true,
})
