import { expect, type Locator, type Page, test } from "@playwright/test";
import { shot } from "../tests/env";
import { writesScreenshots } from "./screenshots";

/**
 * Layout checks shared by the 07.5 web specs (07.5-09, reused by 10-15; generalised from ai-chat-visual.spec.ts, which
 * keeps its own copy): every visible control has an accessible name, nothing scrolls sideways, every control is a
 * 44 px target below 1024, and review captures in light and dark (C-03, UI-SPEC R11).
 */

/** Visible controls without an accessible name (aria-label, labelledby, text, a `<label>` or title). */
export async function unnamedControls(page: Page): Promise<string[]> {
  return page.evaluate((privateRun) => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const nameOf = (el: Element) => {
      const label = el.getAttribute("aria-label")?.trim();
      if (label) return label;
      const by = el.getAttribute("aria-labelledby");
      if (by) {
        const text = by
          .split(/\s+/u)
          .map((id) => document.getElementById(id)?.textContent ?? "")
          .join(" ")
          .trim();
        if (text) return text;
      }
      const text = (el as HTMLElement).innerText?.trim() || el.textContent?.trim();
      if (text) return text;
      if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return "label";
      if (el.closest("label")?.textContent?.trim()) return "label";
      return el.getAttribute("title")?.trim() ?? "";
    };
    const selector =
      'button, [role="button"], a[href], [role="menuitem"], [role="option"], [role="switch"], [role="tab"], input:not([type="hidden"]), select, textarea';
    return [...document.querySelectorAll(selector)]
      .filter((el) => !el.closest('[aria-hidden="true"], [inert]') && visible(el) && !nameOf(el))
      .map((el, index) => (privateRun ? String(index) : el.outerHTML.slice(0, 200)));
  }, process.env.OCW_CHMU_EVIDENCE === "1");
}

/** The page never scrolls sideways (soft, so one screen never hides the others). */
export async function expectNoSidewaysScroll(page: Page, label = "page"): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect.soft(scrollWidth, `${label}: no sideways scroll`).toBeLessThanOrEqual(innerWidth);
}

/**
 * Below 1024 px every visible button, link, tab, radio and checkbox under `root` is at least 44 × 44. A native radio or
 * checkbox counts by its `<label>` (the hit area a finger uses); visually hidden (sr-only) elements are skipped. An
 * absolutely positioned `::after` with negative insets widens the hit area (a small control over a thumbnail) and counts,
 * as does the `::after` of a stretched link (an unpositioned control whose `::after` fills its positioned row, 07.24-42).
 * A disabled checkbox or radio with no `<label>` is a read-only mark (a Markdown task list's `- [ ]`), not a target, and is
 * skipped; a labelled disabled one still counts by its label (07.45-19).
 */
export async function expectTouchTargets(page: Page, root: string | Locator): Promise<void> {
  const width = page.viewportSize()?.width ?? 1440;
  if (width >= 1024) return;
  const locator = typeof root === "string" ? page.locator(root).first() : root;
  const privateRun = process.env.OCW_CHMU_EVIDENCE === "1";
  const small = await locator.evaluate((el, protectedRun) => {
    const out: string[] = [];
    const controls = el.querySelectorAll(
      'button, a[href], [role="tab"], [role="button"], input[type="radio"], input[type="checkbox"]',
    );
    for (const [index, c] of controls.entries()) {
      if (c.closest('[aria-hidden="true"], [inert]')) continue;
      const s = getComputedStyle(c);
      if (s.display === "none" || s.visibility === "hidden") continue;
      if (c instanceof HTMLInputElement && c.disabled && !c.closest("label") && !c.labels?.length) continue;
      const target = c instanceof HTMLInputElement ? (c.closest("label") ?? c) : c;
      const r = target.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue; // sr-only
      const after = getComputedStyle(c, "::after");
      const reach = (v: string) => {
        const px = Number.parseFloat(v);
        return after.content !== "none" && after.position === "absolute" && px < 0 ? -px : 0;
      };
      let w = r.width + reach(after.left) + reach(after.right);
      let h = r.height + reach(after.top) + reach(after.bottom);
      // A stretched link: the control is not positioned, so its absolute `::after` is placed against the nearest
      // positioned ancestor (a row's `relative` frame with `after:inset-0`), and that box is the hit area a finger uses.
      const insets = [after.top, after.right, after.bottom, after.left].map((v) => Number.parseFloat(v));
      if (
        after.content !== "none" &&
        after.position === "absolute" &&
        s.position === "static" &&
        insets.every((v) => Number.isFinite(v))
      ) {
        let block = c.parentElement;
        while (block && getComputedStyle(block).position === "static") block = block.parentElement;
        if (block) {
          const [top, right, bottom, left] = insets as [number, number, number, number];
          w = Math.max(w, block.clientWidth - left - right);
          h = Math.max(h, block.clientHeight - top - bottom);
        }
      }
      if (w < 43.5 || h < 43.5) {
        // Protected checks never return markup, identifiers, labels or entered values.
        out.push(
          protectedRun
            ? [
                index,
                Math.round(w * 100) / 100,
                Math.round(h * 100) / 100,
                Math.round(r.left),
                Math.round(r.top),
                Number(c instanceof HTMLInputElement),
                Number(c instanceof HTMLAnchorElement),
              ].join(",")
            : `${Math.round(w)}×${Math.round(h)} ${c.outerHTML.slice(0, 140)}`,
        );
      }
    }
    return out;
  }, privateRun);
  if (privateRun && small.length)
    throw new Error("Agent targets " + [width, small.length, ...small.slice(0, 5)].join(","));
  expect.soft(small, "controls under 44 × 44 below 1024").toEqual([]);
}

/**
 * Saves `<name>.png`, switches to dark, saves `<name>-dark.png`, and restores light. No-op without
 * OCW_E2E_SCREENSHOT_DIR, and in a spec this run writes no screenshots for (`writesScreenshots`, as `shot` decides):
 * CI sets the folder for one spec's review (07.13.1.1-08), so every other spec keeps its pointer, theme and toasts.
 * Toasts are waited out so they never cover what is reviewed.
 */
export async function captureReview(page: Page, name: string): Promise<void> {
  if (!process.env.OCW_E2E_SCREENSHOT_DIR) return;
  if (!writesScreenshots(test.info().file, process.env.OCW_E2E_SCREENSHOT_SPECS)) return;
  const viewport = page.viewportSize();
  // A pointer resting on the toaster (a tap under a phone's top-center toasts) keeps it expanded, which pauses its
  // timers: the pointer leaves it first (toasts sit top-center on a phone, bottom-right above), then they expire.
  if (viewport) await page.mouse.move(4, viewport.height - 4);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10_000 });
  // The pointer rests on an empty edge, so no hover state is captured by accident.
  if (viewport && viewport.width >= 1024) await page.mouse.move(viewport.width - 4, viewport.height - 4);
  await page.emulateMedia({ colorScheme: "light" });
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}
