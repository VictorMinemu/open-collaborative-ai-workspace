import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Playwright can attach a page snapshot and an error-context.md even with
 * screenshots, videos and traces off. Limit transient files to a new private
 * directory. Keep only the explicit, reviewed captures outside that directory.
 */
export function privatePlaywrightOutput() {
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
  return {
    outputDir: join(mkdtempSync(join(tmpdir(), "ocw-chmu-playwright-")), "output"),
    preserveOutput: "never" as const,
    retries: 0,
  };
}
