import { basename } from "node:path";
import { test as base } from "@playwright/test";
import { helperStep, privateStep, sanitizePrivateFailure } from "./keys-private";
import { isDeviceReview } from "./screenshots";

/** Keep the failure status. Drop error messages and attachments before the automatic artifact recorder runs.
 * Playwright starts beforeAll and afterAll in their own fixture scopes. Request privateOutput
 * in both hooks explicitly, including hooks with no other fixture dependencies. */
export const test = base.extend<{ privateOutput: undefined }>({
  privateOutput: [
    async ({ browserName }, use, info) => {
      if (process.env.OCW_KEYS_PRIVATE !== "1" && !isDeviceReview(info.file)) return use(undefined);
      try {
        if (!browserName) throw new Error("Private run needs a browser");
        await use(undefined);
      } finally {
        for (const error of info.errors) {
          const frame = error.stack?.split(`${info.file}:`)[1]?.match(/^(\d{1,5}):\d+/u);
          const line =
            helperStep(error.stack) || privateStep(error, basename(info.file)) || Number(frame?.[1]);
          if (line) info.annotations.push({ type: "private-line", description: String(line) });
          sanitizePrivateFailure(error);
        }
        if (info.attachments.length) {
          info.attachments.splice(0);
          info.status = "failed";
        }
      }
    },
    { auto: true },
  ],
});

/** A private receipt names a checked condition, never the observed value. */
export function checkedControl(kind: "permitted" | "refused", valid: boolean) {
  if (!valid) throw Error("Private control failed");
  test.info().annotations.push({ type: `private-${kind}` });
}
