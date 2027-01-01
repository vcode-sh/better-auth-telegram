import { defineConfig } from "vitest/config";

/**
 * Adapter lane: the core flows against real databases. `npm run test:adapters`
 * starts them and sets the BAT_TEST_*_URL variables (scripts/test-adapters.sh).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.adapter.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
