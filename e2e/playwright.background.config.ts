import { defineConfig } from "@playwright/test";
import { validateRunning } from "../scripts/background-proof-host.mjs";

const plan = validateRunning(process.env);
export default defineConfig({
  testDir: "./proof",
  testMatch: /background-real-cell\.proof\.ts$/,
  outputDir: "./test-results/background-proof",
  timeout: 480000,
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${plan.api}`,
    extraHTTPHeaders: { origin: `http://127.0.0.1:${plan.api + 1}` },
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
