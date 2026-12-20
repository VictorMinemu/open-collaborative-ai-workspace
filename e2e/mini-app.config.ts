import { defineConfig } from "@playwright/test";
import standard from "./playwright.config";
import { privatePlaywrightOutput } from "./support/chmu-output";

export default defineConfig(standard, {
  use: { trace: "off", screenshot: "off", video: "off" },
  reporter: [["./support/mini-app-reporter.ts"]],
  workers: 1,
  ...privatePlaywrightOutput(),
});
