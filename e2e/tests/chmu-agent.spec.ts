import { expect, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import {
  agentProfiles,
  checkAgentList,
  observed,
  profileName,
  startAgentWorld,
} from "../support/chmu-agent-world";
import { expectAgentFit, expectAgentFocus } from "../support/chmu-responsive";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(900000);

test("open and return to the exact Agent row, search, change agents, and cancel a rename", async ({
  browser,
}, info) => {
  const w = await startAgentWorld(browser, info);
  const { page, list, bot, other, chat, older, row, go } = w;
  try {
    for (const profile of agentProfiles(info.project.name))
      await test.step(profileName(profile), async () => {
        await go(profile);
        await expect(row(chat)).toBeVisible();
        await checkAgentList(page);
        const trigger = page.getByTestId("agent-switcher");
        await trigger.click();
        const options = page.getByTestId("agent-switcher-menu");
        await expectAgentFit(page, options);
        await page.keyboard.press("Escape");
        await expectAgentFocus(trigger);
        await trigger.press("Enter");
        await options.getByTestId("agent-option").filter({ hasText: other.name }).click();
        // Switching opens the agent landing route first. Wide screens then replace it
        // with the newest chat, remounting the switcher. Use the settled workspace.
        const switched = async (agent: typeof bot, id: string) => {
          const path = `/agent/${agent.id}`;
          await expect(page).toHaveURL(BASE_URL + (profile.width < 768 ? path : path + "/c/" + id));
          await expect(trigger).toContainText(agent.name);
          await expect(row(id)).toBeVisible();
          if (profile.width >= 768) {
            const active = page.locator(`[data-testid="agent-chat"][data-chat-id="${id}"]`);
            await expect(active.getByTestId("composer")).toBeVisible();
          }
        };
        await switched(other, other.dmId);
        await expect(options).toHaveCount(0);
        await expect(list).toBeVisible();
        await trigger.click();
        await expect(options).toBeVisible();
        await options.getByTestId("agent-option").filter({ hasText: bot.name }).click();
        await switched(bot, chat);
        observed(info, profile, "switch");

        const toggle = page.getByTestId("agent-search-toggle");
        await toggle.click();
        const query = page.getByTestId("agent-search-input");
        await expect(query).toBeFocused();
        await query.fill("Launch");
        const hits = list.locator('[data-testid="agent-search-result"][data-kind="chat"]');
        await expect(hits.filter({ hasText: "Launch plan" })).toBeVisible();
        await expect(hits.filter({ hasText: "Launch notes" })).toHaveCount(0);
        await page.getByTestId("agent-search-archived").click();
        await expect(hits.filter({ hasText: "Launch notes" })).toBeVisible();
        await query.press("Escape");
        await expect(query).toHaveValue("");
        await expect(row(older)).toBeVisible();
        await expectAgentFit(page, list);
        await query.press("Escape");
        await expectAgentFocus(toggle);
        await expect(row(older)).toHaveCount(0);
        observed(info, profile, "search", "archived");
        const pinned = list.locator('[data-group="pinned"]');
        await expect(pinned).toContainText("Launch plan");
        const menu = row(chat).getByTestId("agent-chat-row-menu-button");
        if (profile.width < 640) {
          const target = row(chat).locator("a");
          await target.scrollIntoViewIfNeeded();
          const point = await target.evaluate((link) => {
            const box = link.getBoundingClientRect();
            return { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
          });
          const touch = { pointerType: "touch", isPrimary: true, pointerId: 7, ...point };
          const before = page.url();
          await target.dispatchEvent("pointerdown", touch);
          const surface = page.getByTestId("agent-chat-row-menu");
          await expect(surface).toBeVisible();
          await target.dispatchEvent("pointerup", touch);
          await target.dispatchEvent("click", point);
          await expectAgentFit(page, surface);
          await expect(surface.getByRole("heading", { name: "Launch plan" })).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(surface).toHaveCount(0);
          await expect(page).toHaveURL(before);
          await expectAgentFocus(menu);
          await menu.tap();
        } else await menu.click();
        await expect(page.getByTestId("agent-row-pin")).toHaveText("Unpin from top");
        await page.getByTestId("agent-row-rename").click();
        const title = row(chat).getByTestId("agent-chat-row-title-input");
        await expect(title).toBeFocused();
        await title.fill("Unsaved title");
        await title.press("Escape");
        await expect(row(chat)).toContainText("Launch plan");
        await expect(row(chat)).not.toContainText("Unsaved title");
        await expect(row(chat).locator(":focus")).toHaveCount(1);
        if (profile.width === 320) await shot(page, "A/list-before");
        const link = row(chat).getByRole("link");
        await link.scrollIntoViewIfNeeded();
        await link.press("Enter");
        await expect(page).toHaveURL(BASE_URL + `/agent/${bot.id}/c/${chat}`);
        const view = page.locator(`[data-testid="agent-chat"][data-chat-id="${chat}"]`);
        await expectAgentFit(page, view);
        const optionsButton = view.getByTestId("agent-chat-menu-button");
        await optionsButton.click();
        const chatMenu = page.getByTestId("agent-chat-menu");
        await expectAgentFit(page, chatMenu);
        await page.keyboard.press("Escape");
        await expect(chatMenu).toHaveCount(0);
        await expectAgentFocus(optionsButton);
        if (profile.width < 768) {
          await expect(list).toHaveCount(0);
          await page.getByTestId("agent-back").click();
          await expectAgentFocus(link);
        } else await expect(link).toBeVisible();
        observed(info, profile, "rename", "pinned", "chat");
      });
  } finally {
    await w.close();
  }
});

import { setupScenarios } from "../support/chmu-agent-setup";

setupScenarios();

import { chatActionScenarios } from "../support/chmu-agent-actions";

chatActionScenarios();

import { recordsScenarios } from "../support/chmu-agent-records";

recordsScenarios();

import { contextScenario, integrationScenarios } from "../support/chmu-agent-integrations";

// The screenshot allowlist uses the declaring spec, including for a shared scenario.
test(
  "remove a context reference, reopen it after a membership change and refuse stale delivery",
  contextScenario,
);
integrationScenarios();

import { permissionScenarios } from "../support/chmu-agent-permissions";

permissionScenarios();
