import { lstatSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { contrastOf, expectNoSeriousA11y } from "./a11y";
import { BASE_URL } from "./actors";
import { privateFolderEvidence } from "./folder-evidence";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets, unnamedControls } from "./layout";
import {
  assertFolderStack,
  type FolderStem,
  folderCaptureList,
  folderCaptureName,
  folderCaptureSafe,
} from "./local-folders";
import { writesScreenshots } from "./screenshots";

/** Use the normal review capture pass only after checking both themes and
 * the actual renderer. Screen text and form contents never enter an error. */
export async function captureFolder(
  page: Page,
  stem: FolderStem,
  width: number,
  selector: string,
  focus: Locator,
  copy: Locator,
  next?: Locator,
) {
  assertFolderStack();
  if (new URL(page.url()).origin !== new URL(BASE_URL).origin) throw Error("Unexpected capture surface");
  const name = folderCaptureName(stem, width, false).slice(0, -4);
  const directory = process.env.OCW_E2E_SCREENSHOT_DIR;
  const files =
    directory && writesScreenshots(test.info().file, process.env.OCW_E2E_SCREENSHOT_SPECS)
      ? privateFolderEvidence(process.env.OCW_E2E_ENV_FILE ?? "", directory, stem, width)
      : [];
  const root = page.locator(selector).first();
  await expect(root).toBeVisible();
  await expect(copy).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(await page.evaluate(() => window.innerWidth)).toBe(width);
  const isDesktop = (folderCaptureList.desktop as readonly string[]).includes(stem);
  expect(await page.evaluate(() => "ocwDesktop" in window)).toBe(isDesktop);
  await focus.focus();
  if (next) {
    // At the first action, go forward and back instead of racing a modal's
    // asynchronous focus wrap. Prove the intervening keyboard destination.
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
    await page.keyboard.press("Shift+Tab");
  } else {
    await page.keyboard.press("Shift+Tab");
    await expect(focus).not.toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(focus).toBeFocused();
  await expect(focus).toBeInViewport({ ratio: 0.85 });
  const check = async () => {
    const display = await page.evaluate(() =>
      [
        document.body.innerText,
        ...Array.from(
          document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
            "input:not([type=hidden]),textarea",
          ),
        )
          .filter((e) => e.getClientRects().length)
          .map((e) => e.value),
      ].join("\n"),
    );
    if (!folderCaptureSafe(display)) throw Error("Unsafe folder evidence refused");
  };
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(colorScheme === "dark");
    await check();
    await expectNoSidewaysScroll(page, name);
    await expectTouchTargets(page, root);
    expect((await unnamedControls(page)).length, "Every visible control needs a name").toBe(0);
    await expectNoSeriousA11y(page, selector, { singleWindow: isDesktop, requireAxe: true });
    await expect(focus).toBeFocused();
    expect(await contrastOf(copy), "Body text contrast").toBeGreaterThanOrEqual(4.5);
    expect(
      await focus.evaluate((el) => {
        const s = getComputedStyle(el);
        return (
          el.matches(":focus-visible") &&
          ((s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none")
        );
      }),
      "Keyboard focus remains visible",
    ).toBe(true);
    expect(
      await root.evaluate((el) =>
        Array.from(el.querySelectorAll("h2,h3,h4,button,label,summary,[role=status]")).every((node) => {
          const s = getComputedStyle(node);
          return (
            !node.getClientRects().length ||
            s.overflowX === "auto" ||
            node.scrollWidth <= node.clientWidth + 1 ||
            s.display === "inline"
          );
        }),
      ),
      "No clipped controls or headings",
    ).toBe(true);
  }
  await check();
  await captureReview(page, name);
  for (const path of files) {
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.size < 1024)
      throw Error("Invalid review image");
  }
}
