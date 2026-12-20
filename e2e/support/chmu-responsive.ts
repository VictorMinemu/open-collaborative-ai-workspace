import { expect, type Locator, type Page } from "@playwright/test";
import type { WebProfile } from "./chmu-matrix";
import { expectNoSidewaysScroll, expectTouchTargets, unnamedControls } from "./layout";

type Geometry = {
  width: number;
  viewportHeight: number;
  scrollWidth: number;
  x: number;
  y: number;
  height: number;
  widthPx: number;
  visible: boolean;
  focused: boolean;
  occluded: boolean;
  backgroundInert: boolean;
  focusable: boolean;
  safeTop: number;
  safeBottom: number;
};
export function checkGeometry(g: Geometry) {
  const min = g.width < 1024 ? 44 : 1;
  if (
    ![g.width, g.viewportHeight, g.scrollWidth, g.x, g.y, g.widthPx, g.height, g.safeTop, g.safeBottom].every(
      Number.isFinite,
    ) ||
    g.width <= 0 ||
    g.viewportHeight <= 0 ||
    g.scrollWidth <= 0 ||
    g.safeTop < 0 ||
    g.safeBottom < 0 ||
    g.scrollWidth > g.width ||
    g.x < 0 ||
    g.y < g.safeTop ||
    g.x + g.widthPx > g.width ||
    g.y + g.height > g.viewportHeight - g.safeBottom ||
    g.widthPx < min ||
    g.height < min ||
    !g.visible ||
    !g.focused ||
    !g.focusable ||
    g.occluded ||
    !g.backgroundInert
  )
    throw new Error(
      "Agent bounds " +
        [
          g.width,
          g.viewportHeight,
          g.scrollWidth,
          g.x,
          g.y,
          g.widthPx,
          g.height,
          g.safeTop,
          g.safeBottom,
          g.visible,
          g.focused,
          g.occluded,
          g.focusable,
          g.backgroundInert,
        ]
          .map((v) => Math.round(Number(v) * 100) / 100)
          .join(","),
    );
}

export async function applyProfile(page: Page, profile: WebProfile) {
  const { width, height, motion, theme, text } = profile;
  await page.setViewportSize({ width, height });
  await page.emulateMedia({
    colorScheme: theme,
    reducedMotion: motion === "reduce" ? "reduce" : "no-preference",
  });
  await page.evaluate(
    ({ theme, text }) => {
      const root = document.documentElement;
      root.classList.toggle("dark", theme === "dark");
      root.style.colorScheme = theme;
      root.style.fontSize = text + "%";
    },
    { theme, text },
  );
  await expect
    .poll(() =>
      page.evaluate(() => ({
        dark: document.documentElement.classList.contains("dark"),
        reduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
        size: parseFloat(getComputedStyle(document.documentElement).fontSize),
      })),
    )
    .toEqual({ dark: theme === "dark", reduce: motion === "reduce", size: text * 0.16 });
}

export async function expectAgentFit(page: Page, root: Locator) {
  await expect(root).toBeVisible();
  await expectNoSidewaysScroll(page, "Agent");
  // Sheets animate into place. Measure the settled target, including pseudo-element hit areas.
  await expect(async () => expectTouchTargets(page, root)).toPass({
    timeout: 2100,
    intervals: [60, 120, 200],
  });
  // Fail with safe counts. The names and underlying markup may contain private values.
  expect((await unnamedControls(page)).length).toBe(0);
}

async function focused(control: Locator) {
  try {
    await expect(control).toBeFocused();
  } catch {
    const metrics = await control
      .evaluate((el) => {
        const current = document.activeElement;
        const r = el.getBoundingClientRect();
        const a = current?.getBoundingClientRect();
        return [
          innerWidth,
          r.x,
          r.y,
          r.width,
          r.height,
          Number(el.hasAttribute("disabled")),
          Number(current === document.body),
          Number(current instanceof HTMLTextAreaElement),
          a?.x ?? -1,
          a?.y ?? -1,
          a?.width ?? -1,
          a?.height ?? -1,
        ].map(Math.round);
      })
      .catch(() => [-1]);
    throw new Error("Agent focus " + metrics.join(","));
  }
}

/** Check the actual focus after a user action. Never set it to make this pass. */
export async function expectAgentFocus(control: Locator, background?: Locator) {
  await focused(control);
  // A closed sheet may still cover its trigger during its exit transition.
  await expect(async () => {
    const backgroundInert = background
      ? await background.evaluate((el) => el.closest('[inert], [aria-hidden="true"]') !== null)
      : true;
    const measured = await control.evaluate((el) => {
      const r = el.getBoundingClientRect(),
        view = window.visualViewport;
      const style = getComputedStyle(el),
        screen = document.documentElement;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)";
      document.body.append(probe);
      const computed = getComputedStyle(probe);
      const safeTop = parseFloat(computed.paddingTop),
        safeBottom = parseFloat(computed.paddingBottom);
      probe.remove();
      return {
        width: view?.width ?? innerWidth,
        viewportHeight: view?.height ?? innerHeight,
        scrollWidth: screen.scrollWidth,
        x: r.left - (view?.offsetLeft ?? 0),
        y: r.top - (view?.offsetTop ?? 0),
        widthPx: r.width,
        height: r.height,
        safeTop,
        safeBottom,
        visible: style.display !== "none" && style.visibility === "visible" && Number(style.opacity) > 0,
        focused: el === document.activeElement,
        occluded: !hit || !el.contains(hit),
        focusable: !el.closest('[inert],[aria-hidden="true"],[disabled]'),
      };
    });
    checkGeometry({ ...measured, backgroundInert });
  }).toPass({ timeout: 2200, intervals: [50, 100, 200] });
}

export async function keyboardRoundTrip(page: Page, start: Locator) {
  await focused(start);
  await page.keyboard.press("Tab");
  await expect(start).not.toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expectAgentFocus(start);
}
