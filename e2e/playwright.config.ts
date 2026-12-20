import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { artifactOptions, artifactWebMatch, privateWebFiles } from "./support/artifact-proof";
import { privatePlaywrightOutput } from "./support/chmu-output";
import { privateOptions } from "./support/keys-private";
import { includesDeviceReview, screenshotSpecsFromArgv } from "./support/screenshots";

/**
 * E2E against a running stack (compose or `pnpm dev`):
 *   docker compose -f compose.yaml -f compose.e2e.yaml up -d --build --wait && pnpm e2e
 * Use a FRESH stack (`docker compose down -v` first): the `setup` project redeems the setup token.
 * Env: OCW_E2E_BASE_URL (default http://localhost:3000), OCW_E2E_API_URL (default http://localhost:4000),
 * OCW_SETUP_TOKEN (default: read from ../.env), OCW_E2E_SCREENSHOT_DIR (optional: save review screenshots).
 * Screenshots are written only by the specs named on the command line (all of them on a run without spec filters);
 * OCW_E2E_SCREENSHOT_SPECS overrides that list (support/screenshots.ts).
 */
// The runner (not a worker) records the specs this run names; the workers inherit it and `shot()` reads it.
const artifact = artifactOptions("web");
const specs = artifact ? undefined : screenshotSpecsFromArgv(process.argv);
if (
  specs !== undefined &&
  process.env.OCW_E2E_SCREENSHOT_SPECS === undefined &&
  !process.env.TEST_WORKER_INDEX
)
  process.env.OCW_E2E_SCREENSHOT_SPECS = specs;
const selected = specs?.split(",") ?? [];
const privateRun = process.env.OCW_KEYS_PRIVATE === "1";
const messaging = process.env.OCW_E2E_MESSAGING === "1";
if (messaging && (privateRun || !process.env.OCW_E2E_MESSAGING_RUN))
  throw new Error("Messaging requires its own dedicated run directory");
const negativeControl = privateRun && process.env.OCW_KEYS_NEGATIVE === "1";
if (privateRun) {
  if (!process.env.OCW_KEYS_RUN_DIR || !process.env.OCW_KEYS_RESULTS)
    throw new Error("A private run requires an owned directory");
}
if (privateRun || messaging) process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
// Protected scenarios must never write a trace, an automatic screenshot or an HTML attachment.
const protectedRun =
  process.env.OCW_CHMU_EVIDENCE === "1" || selected.some((file) => file.startsWith("chmu-"));
if (protectedRun && (messaging || privateRun)) throw new Error("Private proofs need separate runs");
// Full runs and partial file filters can include the protected terminal. Use the same private
// output and numeric reporter without selecting any additional suites or changing their isolation.
const pairingOutput = !artifact && !messaging && !privateRun && includesDeviceReview(selected);
const privateOutput = protectedRun || pairingOutput;

// The shared stack has no protected reporters, mail server, second origin or TLS fixture.
// Keep ordinary coverage (including disabled viewer behavior). Listing files must remain
// possible before provisioning a profile. Evidence runners verify their own exact manifests.
const testIgnore = [/[/\\]setup\.spec\.ts$/];
if (!artifact) testIgnore.push(privateWebFiles);
if (!process.argv.includes("--list")) {
  if (!messaging) {
    if (selected.some((file) => file.startsWith("messaging-")))
      throw new Error("Messaging requires the dedicated isolated messaging runner");
    testIgnore.push(/[/\\]messaging-[^/\\]+\.spec\.ts$/);
  }
  if (!protectedRun) testIgnore.push(/[/\\]chmu-[^/\\]+\.spec\.ts$/);
  if (!process.env.OCW_MINI_APP_PROOF_KEY && !selected.some((file) => file.startsWith("mini-app-")))
    testIgnore.push(/[/\\]mini-app-(?!isolation\.spec|host-csp\.spec)[^/\\]+\.spec\.ts$/);
  if (process.env.OCW_E2E_MAIL !== "1" && !selected.includes("background-follow-ups"))
    testIgnore.push(/[/\\]background-follow-ups\.spec\.ts$/);
  if (
    process.env.OCW_PUBLIC_FILE_ORIGIN !== "http://files-public.localhost:6890" &&
    !selected.includes("delg-public")
  )
    testIgnore.push(/[/\\]delg-public\.spec\.ts$/);
}
function issuerBrowser() {
  const dir = process.env.OCW_KEYS_RUN_DIR;
  if (!privateRun || process.env.OCW_KEYS_ISSUER !== "verify" || !dir) return {};
  const pins = readFileSync(join(dir, "issuer-spki"), "utf8");
  if (!/^[A-Za-z0-9+/]{43}=,[A-Za-z0-9+/]{43}=$/.test(pins)) throw Error("Missing private TLS pins");
  return {
    launchOptions: {
      args: [
        "--host-resolver-rules=MAP issuer.ocw.test 127.0.0.1, MAP workspace.ocw.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost",
        `--ignore-certificate-errors-spki-list=${pins}`,
      ],
    },
  };
}
export default defineConfig({
  testDir: negativeControl ? "./private" : "./tests",
  outputDir: privateRun
    ? `${process.env.OCW_KEYS_RUN_DIR}/output`
    : messaging
      ? `${process.env.OCW_E2E_MESSAGING_RUN}/results`
      : "./test-results",
  preserveOutput: privateRun || messaging ? "never" : "always",
  fullyParallel: false,
  workers: 1,
  retries: !privateRun && !messaging && process.env.CI ? 1 : 0,
  ...(privateOutput ? privatePlaywrightOutput() : {}),
  // CI safety net: the whole run gets 15 minutes (a full desktop run takes about 6), inside the job's 30 (ci.yml).
  // Anything that outlives the per-test timeout (a test with its timeout disabled, a teardown that never settles, a
  // stuck worker) then fails fast with a report instead of running into the job timeout, which cancels the job and
  // skips the failure artifacts.
  globalTimeout: process.env.CI ? 15 * 60_000 : 0,
  reporter: privateRun
    ? [["./support/keys-reporter.ts"]]
    : messaging
      ? [["./support/messaging-reporter.ts"]]
      : privateOutput
        ? [["./support/chmu-reporter.ts"]]
        : [["list"], ["html", { outputFolder: "./playwright-report", open: "never" }]],
  use: {
    ...issuerBrowser(),
    baseURL: process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000",
    ...(privateRun
      ? privateOptions
      : messaging || privateOutput
        ? { trace: "off" as const, screenshot: "off" as const, video: "off" as const }
        : { trace: "retain-on-failure" as const, screenshot: "only-on-failure" as const }),
  },
  projects: negativeControl
    ? [{ name: "private-control", use: devices["Desktop Chrome"] }]
    : [
        {
          name: "setup",
          testMatch: /setup\.spec\.ts/,
          use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
        },
        {
          name: "desktop",
          ...(artifact
            ? {
                testMatch: artifactWebMatch,
                grepInvert:
                  /work-zone-visibility\.spec\.ts .*the chip and its sheet keep the header calm at 390/u,
              }
            : {}),
          // These three deliberate viewport-only controls have matching positive
          // journeys in the other project. Do not turn arbitrary skips into passes.
          ...(privateRun ? { grepInvert: /work-zone-session-settle\.spec\.ts .*on a phone the ⋯/u } : {}),
          testIgnore,
          dependencies: ["setup"],
          use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
        },
        {
          name: "mobile",
          ...(artifact ? { testMatch: artifactWebMatch } : {}),
          ...(privateRun
            ? {
                grepInvert:
                  /work-zone-session-settle\.spec\.ts .*(?:right-click › Settle|Shift\+F10 opens)|approvals-notices\.spec\.ts .*tracer: Sam approves/u,
              }
            : {}),
          testIgnore,
          dependencies: ["setup"],
          use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } },
        },
      ],
  ...artifact,
});
