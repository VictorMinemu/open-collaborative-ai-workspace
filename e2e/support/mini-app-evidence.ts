import { pathToFileURL } from "node:url";
import { expect, type Page } from "@playwright/test";
import { shot } from "../tests/env";

export const appThemes = ["light", "dark"] as const;
export async function appShot(page: Page, state: string, theme: (typeof appThemes)[number]) {
  const size = page.viewportSize();
  expect(size).toEqual(size?.width === 390 ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.body.dataset.exchange
          ? matchMedia("(prefers-color-scheme: dark)").matches
          : document.documentElement.classList.contains("dark"),
      ),
    )
    .toBe(theme === "dark");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, `0737-${state}-${size?.width}${theme === "dark" ? "-dark" : ""}`, "css");
}

export { checkMiniAppProof } from "./mini-app-proof";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void import("./mini-app-runner").then(({ miniAppProofCommand }) =>
    miniAppProofCommand(process.argv.slice(2)),
  );
}
