import { defineConfig, devices } from "@playwright/test";
import { headlessOutput } from "./support/headless-profile";
import { privateOptions } from "./support/keys-private";

/**
 * Real-cell proof of the 03.1 owner's done-criterion (never part of `pnpm e2e`). It runs against the isolated stack
 * with a real OpenClaw cell started by scripts/cell-proof.sh:
 *   OCW_BUNDLED_PLUGINS=none OCW_E2E_API_HOST=0.0.0.0 OCW_E2E_CLAWHUB_URL=https://clawhub.ai \
 *     OCW_MOCK_MODEL_BASE_URL=http://fake-model:18999/v1 bash scripts/e2e-isolated.sh --cmd "bash scripts/cell-proof.sh"
 * CI: .github/workflows/cell-proof.yml (label `cell-proof`). Same base URLs and screenshot helper as the main config.
 */
const desktop = { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } };

const headless =
  process.env.OCW_HEADLESS_ROOT !== undefined ||
  process.env.PROOF_CONTAINER?.startsWith("ocw-headless-proof-");
if (headless) process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";

export default headless
  ? defineConfig({
      outputDir: headlessOutput(process.env),
      preserveOutput: "never",
      workers: 1,
      retries: 0,
      reporter: [["./support/headless-reporter.ts"]],
      use: { ...desktop, ...privateOptions, baseURL: process.env.OCW_E2E_BASE_URL },
      projects: [
        { name: "setup", testDir: "./tests", testMatch: /\/setup\.spec\.ts$/ },
        {
          name: "headless",
          testDir: "./proof",
          testMatch: /\/headless-server\.proof\.ts$/,
          dependencies: ["setup"],
        },
      ],
    })
  : defineConfig({
      outputDir: "./test-results",
      fullyParallel: false,
      workers: 1,
      retries: 0,
      reporter: [["list"], ["html", { outputFolder: "./playwright-report", open: "never" }]],
      use: {
        baseURL: process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000",
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
      },
      projects: [
        { name: "setup", testDir: "./tests", testMatch: /setup\.spec\.ts/, use: desktop },
        {
          name: "proof",
          testDir: "./proof",
          testMatch: /\.proof\.ts$/,
          testIgnore: /(?:background-real-cell|headless-server)\.proof\.ts$/,
          dependencies: ["setup"],
          use: desktop,
        },
        {
          // Phase 07.8 tracer (scripts/sandbox-proof.sh through scripts/e2e-isolated.sh --sandbox): real cell, real API,
          // real sandboxd. API only; its own project so neither proof script runs the other's steps.
          name: "sandbox-proof",
          testDir: "./proof",
          testMatch: /\.sandbox-proof\.ts$/,
          dependencies: ["setup"],
          use: desktop,
        },
      ],
    });
