import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Browser tests select happy-dom with a `@vitest-environment` comment.
    environment: "node",
    environmentOptions: {
      // The widget tests append Telegram's <script>; happy-dom must not log an
      // error for every script it refuses to load.
      happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: true } },
    },
    include: ["src/**/*.test.ts"],
    // Real databases: `npm run test:adapters` (vitest.adapters.config.ts).
    exclude: ["src/**/*.adapter.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/types.ts", // Type definitions only
        "src/testing/**", // Test harness
      ],
      thresholds: {
        lines: 90,
        functions: 80,
        branches: 90,
        statements: 90,
      },
    },
  },
});
