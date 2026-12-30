import { expect, test } from "@playwright/test";
import { agentProfiles, observed, profileName, startAgentWorld } from "./chmu-agent-world";
import { expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";

export function backgroundScenarios() {
  test("open the real background work editors, exercise their validation and cancel before activation", async ({
    browser,
  }, info) => {
    const w = await startAgentWorld(browser, info);
    const { page, list, go } = w;
    const firstLookup = Promise.withResolvers<void>();
    try {
      // Let the first real lookup complete between Tab and Shift+Tab on each viewport project.
      const profiles = agentProfiles(info.project.name);
      await page.route(
        (url) => url.pathname === `/api/v1/background/${w.bot.id}/sources`,
        async (route) => {
          await firstLookup.promise;
          await route.continue();
        },
        { times: 1 },
      );
      for (const profile of profiles)
        await test.step(profileName(profile), async () => {
          await go(profile);
          const dialog = page.getByRole("dialog");
          for (const [entry, title, field, review] of [
            ["follow-ups", "New follow-up", "Outcome to follow", "Review follow-up"],
            ["missions", "New mission", "Objective", "Review plan"],
          ] as const) {
            const row = list.getByTestId(`agent-entry-${entry}`);
            if (!(await row.isVisible())) await list.getByTestId("agent-more-tools").press("Enter");
            await row.click();
            const launch = page.getByRole("button", { name: title, exact: true });
            await launch.press("Enter");
            await expect(dialog).toHaveAccessibleName(title);
            const input = dialog.getByLabel(field, { exact: true });
            await input.fill("Confirm delivery with the project owner");
            await input.press("Tab");
            if (entry === "follow-ups" && profile === profiles[0]) {
              const source = dialog.getByRole("combobox", { name: "Source", exact: true });
              await expect(source).toBeFocused();
              await expect(source).toHaveAttribute("aria-busy", "true");
              firstLookup.resolve();
              await expect(source.getByRole("option", { name: "Date", exact: true })).toHaveCount(1);
              await expect(source).toBeFocused();
            }
            await page.keyboard.press("Shift+Tab");
            await expect(input).toBeFocused();
            await input.clear();
            await expect(dialog.getByRole("button", { name: review, exact: true })).toBeDisabled();
            await expectAgentFit(page, dialog);
            await page.keyboard.press("Escape");
            await expect(dialog).toHaveCount(0);
            await expectAgentFocus(launch);
            if (profile.width < 768) {
              await page.getByTestId("agent-page-back").click();
              await expectAgentFocus(row);
            }
            observed(info, profile, entry);
          }
          const jobs = list.getByTestId("agent-entry-scheduled");
          if (!(await jobs.isVisible())) await list.getByTestId("agent-more-tools").press("Enter");
          await jobs.click();
          const pulse = page.getByRole("region", { name: "Pulse", exact: true });
          const setup = pulse.getByRole("button", { name: "Change settings" });
          await setup.click();
          await expect(dialog).toHaveAccessibleName("Set up pulse");
          const limit = dialog.getByLabel(/Daily pulse limit/);
          await limit.fill("-1");
          await expect(dialog.getByRole("button", { name: "Review", exact: true })).toBeDisabled();
          await expectAgentFit(page, dialog);
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          await expectAgentFocus(setup);
          await keyboardRoundTrip(page, setup);
          observed(info, profile, "pulse");
          const routines = page.getByRole("region", { name: "Routines", exact: true });
          const launch = routines.getByRole("button", { name: /^Review / }).first();
          await launch.press("Enter");
          await expect(dialog).toBeVisible();
          await expect(dialog.getByText(/Review this routine on its own/)).toBeVisible();
          await expectAgentFit(page, dialog);
          await page.keyboard.press("Escape");
          await expectAgentFocus(launch);
          await expect(routines.getByText("Off", { exact: true }).first()).toBeVisible();
          observed(info, profile, "routines");
        });
    } finally {
      firstLookup.resolve();
      await w.close();
    }
  });
}
