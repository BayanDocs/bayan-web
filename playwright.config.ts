import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

// End-to-end tests run against the production build served by `vite preview`, which sends the production security headers.
// Build first (`pnpm build`); `pnpm verify` does both in the right order.
if (!existsSync("dist/index.html")) {
  throw new Error("No production build found: run `pnpm build` before `pnpm test:e2e`.");
}

const port = 4173;
const isCI = process.env["CI"] !== undefined;

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  // A failure is a bug to fix, never something to retry until it passes.
  retries: 0,
  reporter: isCI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    // WebKit's frames sometimes take seconds on CI's macOS 26 Intel runner, and in containers without a graphics processor, where it
    // draws in software at the device-pixel ratio of 2 of Playwright's Desktop Safari profile. A page fills at about one tile per frame
    // (tests/e2e/document.ts), so WebKit's tests get three times Playwright's default time limit.
    //
    // For the same reason WebKit's assertions that wait (toHaveText, expect.poll and the like) get 30 s instead of Playwright's default
    // 5 s. The page answers a test only between two frames, and one look of expect.poll at an element takes two answers, so two slow
    // frames can use up 5 s before a single look is finished: that failed canvas.spec.ts in the nightly run of 2026-12-30, although the
    // page showed what the test expected (WEB-CANVAS-TIMING). In 69 runs on that runner in December 2026 WebKit's longest frame took
    // 7.5 s, so 30 s is twice the time of two such frames. Chromium's took 1.1 s and Firefox's 0.5 s, so these two keep the default,
    // which is more than twice the time of two of theirs. The limit decides how long a test waits, not what it checks;
    // measurements.spec.ts measures how fast the app is.
    { name: "webkit", use: { ...devices["Desktop Safari"] }, timeout: 90_000, expect: { timeout: 30_000 } },
  ],
  webServer: {
    command: `pnpm exec vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !isCI,
  },
});
