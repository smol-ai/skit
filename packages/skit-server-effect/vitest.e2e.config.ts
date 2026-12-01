import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "test/e2e.test.ts",
      "test/e2e-skills-sh.test.ts",
      "test/e2e-author-sync.test.ts",
      "test/e2e-daemon.test.ts",
      "test/e2e-publish.test.ts",
    ],
    setupFiles: ["../../vitest.isolated-home.ts"],
    testTimeout: 180_000,
  },
});
