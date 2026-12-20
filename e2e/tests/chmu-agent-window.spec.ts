import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { pinToRight, storedDock } from "../support/agent-dock";
import { agentProfiles, observed, profileName, startAgentWorld } from "../support/chmu-agent-world";
import {
  applyProfile,
  expectAgentFit,
  expectAgentFocus,
  keyboardRoundTrip,
} from "../support/chmu-responsive";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(900000);
test("dismiss the right dock and use the separate chat window without losing the main chat", async ({
  browser,
}, info) => {
  const w = await startAgentWorld(browser, info);
  const { page, bot, chat, go } = w;
  try {
    for (const profile of agentProfiles(info.project.name))
      await test.step(profileName(profile), async () => {
        const { width, height } = profile;
        await page.setViewportSize({ width, height });
        await pinToRight(page, bot.id, chat);
        await page.goto(BASE_URL + "/chat");
        await applyProfile(page, profile);
        const dock = page.getByTestId("right-dock");
        const mode = width < 768 ? "sheet" : width < 1280 ? "overlay" : "push";
        const open = page.getByTestId(mode === "sheet" ? "pinned-chat-button" : "dock-expand");
        if (mode !== "push") await open.click();
        await expect(dock).toHaveAttribute("data-mode", mode);
        await expect(dock.getByTestId("composer")).toBeVisible();
        await expectAgentFit(page, dock);
        const dismiss = dock.getByTestId(mode === "sheet" ? "dock-close" : "dock-collapse");
        if (mode === "push") {
          await dismiss.focus();
          await keyboardRoundTrip(page, dismiss);
          await dismiss.press("Enter");
        } else {
          await expectAgentFocus(dismiss, page.getByRole("main", { includeHidden: true }).first());
          await page.keyboard.press("Shift+Tab");
          await expect(dock.locator(":focus")).toHaveCount(1);
          await page.keyboard.press("Tab");
          await expectAgentFocus(dismiss);
          if (profileName(profile) === "390-light-normal-100") await shot(page, "A/dock-active");
          await page.keyboard.press("Escape");
        }
        await expect(dock).toHaveCount(0);
        await expectAgentFocus(open);
        await open.press("Enter");
        await expect(dock).toBeVisible();
        await dock.getByTestId(mode === "sheet" ? "dock-unpin" : "dock-close").click();
        await expect.poll(async () => (await storedDock(page))?.item).toBeNull();
        await expect(dock).toHaveCount(0);
        observed(info, profile, "dock");

        // Opening a separate window is intentionally unavailable on a phone.
        // Use the real large-screen trigger and resize the resulting window.
        await go(profile, `/agent/${bot.id}/c/${chat}`);
        const main = page.getByTestId("agent-chat");
        await expect(main).toBeVisible();
        const launch = main.getByTestId("agent-open-window");
        if (width < 768) await expect(launch).toHaveCount(0);
        if (width < 1024) await page.setViewportSize({ width: 1440, height: 900 });
        const [popup] = await Promise.all([page.waitForEvent("popup"), launch.click()]);
        try {
          await expect(popup).toHaveURL(`${BASE_URL}/agent/c/${chat}?window=1`);
          const win = popup.getByTestId("agent-window");
          await expect(win).toBeVisible();
          await applyProfile(popup, profile);
          await expect(popup.getByTestId("app-shell")).toHaveCount(0);
          await expect(win.getByTestId("composer")).toBeVisible();
          await expectAgentFit(popup, win);
          const menu = win.getByTestId("agent-chat-menu-button");
          await menu.press("Enter");
          await expect(menu).toHaveAttribute("aria-expanded", "true");
          await popup.keyboard.press("Escape");
          await expectAgentFocus(menu);
          await keyboardRoundTrip(popup, menu);
          const composer = win.getByTestId("composer");
          const send = win.getByTestId("composer-send");
          const draft = "Review the handoff with the team.\n".repeat(9).trimEnd();
          await composer.fill(draft);
          await expect(send).toBeEnabled();
          await popup.setViewportSize({ width, height: Math.min(height, 520) });
          await expect(composer).toBeFocused();
          await expect(composer).toBeInViewport({ ratio: 1 });
          await expect(send).toBeInViewport({ ratio: 1 });
          await expectAgentFit(popup, win);
          await popup.setViewportSize({ width, height });
          await expect(composer).toHaveValue(draft);
          await composer.fill("");
          await expect(send).toBeDisabled();
        } finally {
          await popup.close();
        }
        await expect(main).toBeVisible();
        await expect(main).toHaveAttribute("data-chat-id", chat);
        observed(info, profile, "detached");
      });
  } finally {
    await w.close();
  }
});
