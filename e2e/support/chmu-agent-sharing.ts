import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { BASE_URL } from "./actors";
import { filesUrl } from "./agent-files";
import { agentProfiles, observed, profileName } from "./chmu-agent-world";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";
import { provideSharedNote, receivedNote } from "./delg-sharing";
import { workspace } from "./files-activity";

/** The source owner and the receiving reader have separate accounts and
 * contexts. Only their regular review and Files paths can create a grant. */
export function sharingScenarios() {
  test("inspect the owner grant, cancel, then revoke a reader's open shared note", async ({
    browser,
  }, info) => {
    const owner = await workspace(browser, "chmu-share-owner");
    try {
      const reader = await workspace(browser, "chmu-share-reader");
      try {
        const confirmations: number[] = [];
        for (const profile of agentProfiles(info.project.name))
          await test.step(profileName(profile), async () => {
            // The same owner may confirm at most ten reviews per minute. Pace
            // fixture creation from actual completions, keeping both accounts.
            if (confirmations.length === 10) {
              const remaining = confirmations.shift()! + 60_000 - performance.now();
              if (remaining > 0) await delay(Math.ceil(remaining));
            }
            const shared = await provideSharedNote(
              owner.api,
              reader.api,
              reader.userId,
              "Review the weekly figures.",
            );
            confirmations.push(performance.now());
            const { page } = reader;
            const own = owner.page;
            await own.setViewportSize({ width: profile.width, height: profile.height });
            await own.goto(BASE_URL + filesUrl(owner.bot.id, "saved", shared.file.id));
            await applyProfile(own, profile);
            const owned = own.getByTestId("file-viewer");
            const menu = owned.getByTestId("file-viewer-menu");
            await expect(owned.getByTestId("file-viewer-name")).toHaveText(shared.file.name);
            await menu.press("Enter");
            await own
              .getByTestId("file-action-menu")
              .filter({ visible: true })
              .getByTestId("file-action-share")
              .click();
            const dialog = own.getByTestId("share-selection");
            const access = dialog.getByRole("region", { name: "Manage access" });
            const revoke = access.getByRole("button", { name: "Remove access", exact: true });
            await expect(revoke).toHaveCount(1);
            await expectAgentFit(own, dialog);
            await revoke.press("Enter");
            const cancel = access.getByRole("button", { name: "Cancel", exact: true });
            await expect(access).toContainText("Copies already received cannot be removed.");
            await cancel.focus();
            await keyboardRoundTrip(own, cancel);
            await cancel.press("Enter");
            await expect(revoke).toHaveCount(1);
            await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
            await expect(dialog).toHaveCount(0);
            await expectAgentFocus(menu);
            await page.setViewportSize({ width: profile.width, height: profile.height });
            await page.goto(BASE_URL + filesUrl(reader.bot.id));
            await applyProfile(page, profile);
            const panel = page.getByTestId("agent-page");
            const go = panel.getByRole("link", { name: "Shared with me", exact: true });
            await go.press("Enter");
            await expect(page).toHaveURL(BASE_URL + "/agent/files/shared");
            const row = panel.getByRole("link").filter({ hasText: shared.file.name });
            await expect(row).toContainText("Viewer");
            await expectAgentFit(page, panel);
            await row.focus();
            await keyboardRoundTrip(page, row);
            await row.press("Enter");
            const view = panel.getByTestId("file-viewer");
            await expect(view).toContainText("Review the weekly figures.");
            await expect(view.getByTestId("file-viewer-name")).toHaveText(shared.file.name);
            await expect(view.getByTestId("file-mode-history")).toHaveCount(0);
            await expect(view.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
            await expectAgentFit(page, view);
            await shared.revoke();
            expect(await receivedNote(reader.api, shared.file.name)).toBeNull();
            await expect(view).toHaveCount(0);
            await expect(panel).toContainText("This file is unavailable.");
            await expect(panel).not.toContainText(shared.file.name);
            await expect(panel).not.toContainText("Review the weekly figures.");
            const back = panel.locator('a[href="/agent/files/shared"]:focus');
            await expectAgentFocus(back);
            await back.press("Enter");
            await expect(page).toHaveURL(BASE_URL + "/agent/files/shared");
            await expect(panel).toContainText("No files have been shared with you.");
            await expect(row).toHaveCount(0);
            observed(info, profile, "sharing");
          });
      } finally {
        await reader.close();
      }
    } finally {
      await owner.close();
    }
  });
}
