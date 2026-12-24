import { expect, test } from "@playwright/test";
import {
  agentProfiles,
  checkAgentList,
  observed,
  profileName,
  startAgentWorld,
} from "../support/chmu-agent-world";
import { expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "../support/chmu-responsive";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(1200000);
test("open every main shortcut, use its live controls and return without a stale detail", async ({
  browser,
}, info) => {
  const w = await startAgentWorld(browser, info);
  const { page, list, go } = w;
  try {
    for (const profile of agentProfiles(info.project.name))
      await test.step(profileName(profile), async () => {
        await go(profile);
        await checkAgentList(page);
        const mobile = profile.width < 768;
        const panel = page.getByTestId("agent-page");
        for (const name of ["approvals", "files", "scheduled", "meetings", "usage"] as const) {
          const entry = list.getByTestId(`agent-entry-${name}`);
          if ((name === "scheduled" || name === "meetings" || name === "usage") && !(await entry.isVisible()))
            await list.getByTestId("agent-more-tools").press("Enter");
          await expect(entry).toBeVisible();
          await entry.press("Enter");
          await expect(panel).toHaveAttribute("data-page", name);
          await expect(panel.getByRole("heading", { level: 1 })).toBeVisible();
          if (mobile) await expect(list).toHaveCount(0);
          else await expect(entry).toHaveAttribute("aria-current", "page");
          if (name === "approvals") {
            const tabs = panel.getByTestId("approval-tabs");
            for (const label of ["Reliability", "Permissions", "Waiting"]) {
              const tab = tabs.getByRole("tab", { name: label, exact: true });
              await tab.click();
              await expect(tab).toHaveAttribute("aria-selected", "true");
              if (label !== "Waiting") {
                await expect(panel.getByTestId(`my-approval-${label.toLowerCase()}`)).toBeVisible();
                await expectAgentFit(page, panel);
              }
            }
            await expect(
              panel.getByTestId("approvals-list").or(panel.getByTestId("approvals-empty")),
            ).toBeVisible();
            await expectAgentFocus(tabs.getByRole("tab", { name: "Waiting", exact: true }));
          }
          if (name === "scheduled") {
            const tabs = panel.getByTestId("scheduled-tabs").getByRole("tab");
            await tabs.last().click();
            await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
            await tabs.first().click();
            await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
            await expectAgentFocus(tabs.first());
          }
          if (name === "meetings") {
            const views = panel.getByRole("navigation", { name: "Meeting views" });
            await views.getByRole("button", { name: "Reviewed drafts" }).click();
            await expect(panel.getByRole("heading", { name: "Reviewed drafts" })).toBeVisible();
            await views.getByRole("button", { name: "Recordings" }).click();
            await expect(panel.getByRole("heading", { name: "Recordings" })).toBeVisible();
            const upcoming = views.getByRole("button", { name: "Upcoming" });
            await upcoming.click();
            await expect(upcoming).toHaveAttribute("aria-pressed", "true");
            await upcoming.focus();
            await keyboardRoundTrip(page, upcoming);
          }
          if (name === "usage") {
            const period = panel.getByRole("group", { name: "Period" });
            await period.getByRole("button", { name: "Custom" }).click();
            await expect(panel.getByLabel("Start date in UTC")).toBeVisible();
            const today = period.getByRole("button", { name: "Today" });
            await today.click();
            await expect(panel.getByLabel("Start date in UTC")).toHaveCount(0);
            await expectAgentFocus(today);
            if (profileName(profile) === "1440-dark-reduce-100") await shot(page, "A/usage-completed");
          }
          if (name === "files") {
            const root = panel.locator(
              `[data-testid="files-${mobile ? "level" : "tree"}-row"][data-root="memory"][data-kind="root"]`,
            );
            if (mobile) {
              await root.click();
              await expect(panel.getByTestId("files-level")).not.toHaveAttribute("data-level", "home");
              await panel.getByTestId("agent-page-back").click();
              await expect(panel.getByTestId("files-level")).toHaveAttribute("data-level", "home");
            } else {
              // Memory starts collapsed, and a visit remembers the previous expansion.
              await expect(root).toHaveAttribute("aria-expanded", /^(true|false)$/u);
              const expanded = (await root.getAttribute("aria-expanded")) === "true";
              await root.click();
              await expect(root).toHaveAttribute("aria-expanded", String(!expanded));
              await root.click();
              await expect(root).toHaveAttribute("aria-expanded", String(expanded));
              await expectAgentFocus(root);
            }
          }
          await expectAgentFit(page, panel);
          if (mobile) {
            await panel.getByTestId("agent-page-back").click();
            await expectAgentFocus(entry);
          } else await expect(list).toBeVisible();
          observed(info, profile, name === "usage" ? "personal-usage" : name);
          if (name === "approvals") observed(info, profile, "reliability");
        }
        // Legacy links still open the settings even while the shortcut is hidden.
        await go(profile, "/agent/notices");
        await expect(panel).toHaveAttribute("data-page", "notices");
        const settings = page.getByTestId("notices-settings");
        await settings.click();
        const sheet = page.getByTestId("notice-settings-sheet");
        await expect(sheet.getByTestId("notice-digest-switch")).toBeVisible();
        await expectAgentFit(page, sheet);
        await page.keyboard.press("Escape");
        await expectAgentFocus(settings);
        observed(info, profile, "notices");
      });
  } finally {
    await w.close();
  }
});

import { backgroundScenarios } from "../support/chmu-agent-background";

backgroundScenarios();

import { appScenarios, publisherScenarios } from "../support/chmu-agent-apps";

appScenarios();
publisherScenarios();

import { sharingScenarios } from "../support/chmu-agent-sharing";

sharingScenarios();
