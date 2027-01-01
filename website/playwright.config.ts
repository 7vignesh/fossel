import { defineConfig } from "@playwright/test";

/** Run `npm run build` first: the tests check built output, not a dev server. */
export default defineConfig({
  testDir: "tests",
  forbidOnly: Boolean(process.env.CI),
  // No retries: a flaky parity check should be fixed, not hidden.
  retries: 0,
  reporter: "list",
  // Expected images are taken from the current site during the run, so they are
  // temporary output and never committed.
  snapshotPathTemplate: "test-results/expected/{arg}{ext}",
  use: { browserName: "chromium" },
  webServer: [
    { command: "node scripts/serve.mjs .generated/legacy 4310", url: "http://127.0.0.1:4310/docs/" },
    { command: "node scripts/serve.mjs out 4311", url: "http://127.0.0.1:4311/framework-floor/" },
  ],
});
