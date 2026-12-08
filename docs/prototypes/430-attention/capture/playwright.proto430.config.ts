import { defineConfig } from "@playwright/test";
import { playwrightPortEnv } from "./e2e/playwright-port-window.js";
Object.assign(process.env, playwrightPortEnv(process.env, process.pid));
export default defineConfig({
  testDir: "./e2e", testMatch: "**/proto430.capture.ts", outputDir: "test-results/proto430",
  timeout: 120_000, workers: 1, retries: 0, reporter: "list",
  use: { browserName: "chromium", headless: true, colorScheme: "dark", contextOptions: { reducedMotion: "reduce" }, trace: "off", video: "off", screenshot: "off" },
});
