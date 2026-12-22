import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import { FAKE_COMPOSIO_KEY } from "../../infra/fake-model/fake-composio.mjs";
import { expectNoSeriousA11y } from "./a11y";
import { type Actor, apiAs, ensureMember, openAs } from "./actors";
import { send } from "./agent-section";
import { FAKE_URL, openPersonalAgentChat } from "./bot-tools";
import { connectCard, freshConnectAgent, nextConnect } from "./connect";
import type { FakeCellPlugin } from "./fake-cell-plugin";
import { captureReview, expectNoSidewaysScroll } from "./layout";

export { FAKE_COMPOSIO_KEY };
export async function resetFakeAdvanced(api: APIRequestContext) {
  expect(FAKE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const reset = await api.post(`${FAKE_URL}/composio/__control`, {
    data: { reset: true, validKeys: [FAKE_COMPOSIO_KEY] },
  });
  expect(reset.ok()).toBe(true);
}

export async function askForGmail(
  admin: APIRequestContext,
  browser: Browser,
  cell: FakeCellPlugin,
  project: string,
  second = false,
) {
  const actor: Actor = {
    name: `${second ? "Robin" : "Iris"} ${project === "mobile" ? "Lopez" : "Lee"}`,
    email: `advanced-${project}-${second ? "second" : "first"}@ocw.test`,
    password: "synthetic-advanced-e2e-password",
  };
  const id = await ensureMember(admin, actor, "standard");
  const member = await apiAs(actor);
  const bot = await freshConnectAgent(actor, member, id, "Nova");
  await member.dispose();
  const opened = await openAs(browser, actor, project);
  const { page } = opened;
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const from = cell.connectRequests.length;
    await send(page, 'Connect Gmail [[call ocw_connect {"service":"Gmail","language":"en"}]]');
    const ask = await nextConnect(cell, from, bot.id);
    expect(ask.status, JSON.stringify(ask.body)).toBe(200);
    expect(ask.body).toMatchObject({ ok: true, card: "waiting_admin" });
    const card = await connectCard(page);
    await expect(card.getByTestId("connect-card")).toHaveAttribute("data-widget", "waiting_admin");
    await expect(card).not.toContainText(/composio/i);
    await expect(card.getByRole("button", { name: "Cancel request" })).toBeVisible();
    return { ...opened, actor, bot, card, userId: id };
  } catch (error) {
    await opened.context.close();
    throw error;
  }
}

export async function reviewAdvanced(page: Page, name: string, selector: string) {
  const region = page.locator(selector);
  await expect(region).toBeVisible();
  await region.scrollIntoViewIfNeeded();
  await expectNoSidewaysScroll(page, name);
  if (name === "settings" && (page.viewportSize()?.width ?? 1440) < 1024) {
    const buttons = region.getByRole("button");
    await expect(buttons).toHaveCount(2);
    for (const button of await buttons.all()) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expectNoSeriousA11y(page, selector, { requireAxe: true });
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await expect
    .poll(() =>
      region.evaluate(
        (node) => node.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
      ),
    )
    .toBe(0);
  await captureReview(page, `0743-${name}-${page.viewportSize()?.width}`);
}
