import { defineConfig } from "@playwright/test";
import { artifactOptions, privateDesktopFile } from "../../../e2e/support/artifact-proof";
import { privatePlaywrightOutput } from "../../../e2e/support/chmu-output";

// Electron smoke test: `pnpm --filter @ocw/desktop test:smoke` (builds first).
// Uses an isolated profile + OCW_HOME, a fake enrollment API, and the web app on :3000 if running.
const artifact = artifactOptions("desktop");
export default defineConfig({
  testDir: ".",
  testMatch: artifact ? privateDesktopFile : /.*\.e2e\.ts/,
  ...(artifact ? {} : { testIgnore: privateDesktopFile }),
  outputDir: "./test-results",
  ...(process.env.OCW_CHMU_EVIDENCE === "1" || process.env.OCW_MINI_APP_PROOF_KEY
    ? privatePlaywrightOutput()
    : {}),
  timeout: 120_000,
  workers: 1,
  reporter: process.env.OCW_CHMU_EVIDENCE === "1" ? [["../../../e2e/support/chmu-reporter.ts"]] : [["list"]],
  use: { trace: "off", screenshot: "off", video: "off" },
  ...artifact,
});
