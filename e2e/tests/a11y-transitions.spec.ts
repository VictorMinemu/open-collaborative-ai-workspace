import { expect, test } from "@playwright/test";
import { expectNoSeriousA11y, waitForTransitions } from "../support/a11y";

test("the accessibility scan waits for a dialog fade and ignores stationary decorations", async ({
  page,
}) => {
  await page.setContent(`
    <main>
      <section aria-label="Review"><button>Approve</button><span aria-hidden="true"></span></section>
    </main>
  `);
  await page.evaluate(() => {
    const fade = document.querySelector("main")!.animate({ opacity: [0, 1] }, 240);
    fade.onfinish = () => document.body.setAttribute("data-faded", "yes");
    const badge = document.querySelector("span")!;
    badge.animate({ opacity: [0.5, 1] }, 500).pause();
    badge.animate({ transform: ["none", "rotate(10deg)"] }, 500).playbackRate = 0;
    badge.animate({ opacity: [0.5, 1] }, { duration: 700, iterations: Infinity });
  });
  await expectNoSeriousA11y(page, "section", { requireAxe: true });
  expect(await page.locator("body").getAttribute("data-faded")).toBe("yes");
});

test("the scan can finish a real fade while a timed skill-card capture holds the page clock", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  const heldAt = new Date("2026-01-01T00:00:05Z");
  await page.clock.pauseAt(heldAt);
  await page.setContent("<main><section aria-label='Draft'><button>Save</button></section></main>");
  await page.evaluate(() => {
    document.querySelector("main")!.animate({ opacity: [0, 1] }, 500);
  });
  await waitForTransitions(page.locator("section"));
  expect(
    await page.evaluate(() => ({
      now: Date.now(),
      finished: document.querySelector("main")!.getAnimations().length === 0,
    })),
  ).toEqual({ now: heldAt.getTime(), finished: true });
});
