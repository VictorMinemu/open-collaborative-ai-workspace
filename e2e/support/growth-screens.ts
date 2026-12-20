import { expect, type Locator, type Page, test } from "@playwright/test";
import { screenChecks } from "./agent-section";
import { captureReview } from "./layout";
import { bothSearchWidths, revealSearchAnchor } from "./search";

export const GROWTH_STEMS = [
  "capacity",
  "near-full",
  "split-preview",
  "saved-topic",
  "folder-index",
  "restricted",
  "spill-approval",
  "consent",
  "history",
  "journal",
  "style",
  "shared-proposal",
  "skill-suggestion",
  "automation-suggestion",
  "examples",
  "comparison",
  "completion",
  "reviewer",
] as const;
type Stem = (typeof GROWTH_STEMS)[number];
export function growthCaptureName(stem: Stem, width: number, dark = false) {
  if (!GROWTH_STEMS.includes(stem) || ![390, 1440].includes(width)) throw Error("Unknown review capture.");
  return `0729-${stem}-${width}${dark ? "-dark" : ""}`;
}

type CaptureOptions = {
  root: string;
  touch?: string | Locator;
  anchor: Locator;
  state?: string;
  ready?: (width: 390 | 1440) => Promise<void>;
};
export async function growthScreen(page: Page, stem: Stem, options: CaptureOptions) {
  const dark = await page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  try {
    await bothSearchWidths(page, async (width) => {
      await options.ready?.(width);
      const name = growthCaptureName(stem, width);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        await revealSearchAnchor(options.anchor);
        await expect(options.anchor).toBeVisible();
        await screenChecks(page, `${name} (${colorScheme})`, {
          root: options.root,
          touch: options.touch ?? options.root,
        });
        if (options.state && process.env.OCW_E2E_SCREENSHOT_DIR)
          await test.info().attach(`${name}-${options.state}-${colorScheme}`, {
            body: await page.screenshot({ animations: "disabled" }),
            contentType: "image/png",
          });
      }
      if (!options.state) await captureReview(page, name);
    });
  } finally {
    await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  }
}
