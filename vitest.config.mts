import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      exclude: [
        "src/**/_generated/**",
        "src/**/*.test.ts",
        "src/component/convex.config.ts",
        "src/testing/**",
      ],
      include: [
        "src/**/*.ts",
        "example/convex/{actions,clients,internal_mutations,mutations,queries}.ts",
      ],
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
    environment: "edge-runtime",
    exclude: ["**/node_modules/**", "dist/**"],
    /** Shared dev hosts: keep test parallelism low. */
    maxWorkers: 2,
    typecheck: {
      tsconfig: "./tsconfig.test.json",
    },
  },
});
