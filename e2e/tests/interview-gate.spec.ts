import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import type { OnboardingState } from "../../packages/contracts/src/onboarding";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { pinToRight } from "../support/agent-dock";
import { newChat, reviewScreen, samApi, startCell } from "../support/agent-section";
import { freshPersonalBot, openPersonalAgentChat } from "../support/bot-tools";
import { endInterview } from "../support/interview-seed";
import { asSuperuser } from "../support/superuser";

/**
 * 35-19 (D-17, D-18; UI-SPEC revision block, "The interview gate"): leaving the stage does not unlock the agent. While
 * its interview runs, every Agent section route of that agent lands on the stage (`replace`), except the stage and the
 * interview conversation, and the right dock, the `?window=1` chat window and quick chat show the gate notice for its
 * other chats, each pointing back to the interview. Team chat and the viewer-wide pages stay open. When the interview
 * ends every surface shows the chat again, and an agent with no interview row keeps its one-time offer and decline.
 * D-20: only the first interview locks; a `/perfil` re-run once a profile was confirmed leaves every surface open.
 * Interviews end only through plan 16's seed helper (D-16: no owner skip).
 */

const WAIT = { timeout: 20_000 };
const welcome = (botId: string) => new RegExp(`/agent/${botId}/welcome(\\?|$)`);

async function onboarding(api: APIRequestContext, botId: string): Promise<OnboardingState> {
  const res = await api.get(`/api/v1/agents/${botId}/onboarding`);
  expect(res.ok(), `onboarding of ${botId}: ${res.status()}`).toBe(true);
  return (await res.json()) as OnboardingState;
}

/**
 * Opens the agent's DM in the main view. Scoped to the page's chat: at 1440 a pinned chat beside it in the dock has a
 * composer of its own.
 */
async function openDm(page: Page, bot: { id: string; dmId: string }) {
  await page.goto(`${BASE_URL}/agent/${bot.id}/c/${bot.dmId}`);
  const chat = page.locator(`[data-testid="agent-chat"][data-chat-id="${bot.dmId}"]`);
  await expect(chat.getByTestId("composer")).toBeVisible(WAIT);
  return chat;
}

/** Types `/perfil` in the agent's DM, which restarts the interview there (its strip shows). */
async function restartInterview(page: Page, sam: APIRequestContext, bot: { id: string; dmId: string }) {
  const chat = await openDm(page, bot);
  const box = chat.getByTestId("composer");
  await box.click();
  await box.fill("/perfil");
  await box.press("Enter");
  await expect
    .poll(async () => onboarding(sam, bot.id), { ...WAIT, message: "the interview restarts in the DM" })
    .toMatchObject({ status: "running", conversationId: bot.dmId });
  await expect(chat.getByTestId("interview-strip")).toBeVisible(WAIT);
}

/**
 * A confirmed profile (D-20): the owner's own `PROFILE.md` in their personal scope with the agent, written as the
 * person (the only actor the API lets write it outside the profile card).
 */
async function confirmProfile(sam: APIRequestContext, botId: string): Promise<void> {
  const scope = await sam.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: botId } });
  expect(scope.ok(), `personal scope: ${scope.status()}`).toBe(true);
  const { id } = (await scope.json()) as { id: string };
  const file = await sam.post(`/api/v1/memory/scopes/${id}/files`, {
    data: { path: "PROFILE.md", content: "# Sam\n\n## Work\n\nPlans the team's week.\n" },
  });
  expect(file.ok(), `PROFILE.md: ${file.status()} ${await file.text()}`).toBe(true);
}

/** Opens `path` and expects it to land on the agent's stage. */
async function landsOnStage(page: Page, path: string, botId: string): Promise<void> {
  await page.goto(`${BASE_URL}${path}`);
  await expect(page, `${path} lands on the stage`).toHaveURL(welcome(botId), WAIT);
  await expect(page.getByTestId("onboarding-stage")).toBeVisible(WAIT);
}

test("while the interview runs, the agent's routes land on the stage and the rest stays open", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const { sam, samId } = await samApi();
  const bot = await freshPersonalBot(SAM, samId, { interview: "running" });
  const cell = await startCell();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    expect((await onboarding(sam, bot.id)).status).toBe("running");

    // ---- Every route that names or selects the agent lands on its stage.
    for (const path of [
      "/agent",
      `/agent/${bot.id}`,
      `/agent/${bot.id}/new`,
      `/agent/${bot.id}/scheduled`,
      `/agent/${bot.id}/files`,
      `/agent/${bot.id}/import`,
    ])
      await landsOnStage(page, path, bot.id);

    // `replace`: Back from the stage never returns to the gated page (and so never loops).
    await page.goto(`${BASE_URL}/chat`);
    await landsOnStage(page, `/agent/${bot.id}/scheduled`, bot.id);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/scheduled/);

    // ---- The interview conversation itself opens, with its strip (the strip's resume link, a notification).
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    await expect(page.getByTestId("interview-strip")).toBeVisible(WAIT);
    await expect(page).toHaveURL(new RegExp(`/agent/${bot.id}/c/${bot.dmId}`));

    // ---- Team chat and the viewer-wide pages are never gated.
    await page.goto(`${BASE_URL}/chat`);
    await expect(page).toHaveURL(/\/chat/);
    await expect(page.getByTestId("onboarding-stage")).toHaveCount(0);
    for (const path of ["/agent/approvals", "/agent/notices"]) {
      await page.goto(`${BASE_URL}${path}`);
      await expect(page.locator(`[data-testid="agent-page"]`).first()).toBeVisible(WAIT);
      await expect(page).toHaveURL(new RegExp(`${path}(\\?|$)`));
    }
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});

test("the dock, the chat window and quick chat show the notice, ungate after the end, and a row-less agent keeps its offer", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const mobile = info.project.name === "mobile";
  const { sam, samId } = await samApi();
  // A normal agent (its interview ended by the seed), with a second chat pinned to the right.
  const bot = await freshPersonalBot(SAM, samId);
  const cell = await startCell();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const second = await newChat(sam, bot.id, "Plan my week");
    await pinToRight(page, bot.id, second);
    const windowUrl = `${BASE_URL}/agent/c/${second}?window=1`;

    // ---- `/perfil` in the DM restarts the interview there: the gate follows that conversation. No profile was ever
    // confirmed (the seed ended the first interview), so this is still the first interview and it locks (D-20).
    await restartInterview(page, sam, bot);

    // ---- The dock: the notice instead of the pinned chat; its action opens the stage.
    const dock = page.getByTestId("right-dock");
    const openDock = async () => {
      await page.goto(`${BASE_URL}/chat`);
      if (mobile) await page.getByTestId("pinned-chat-button").click();
      await expect(dock).toBeVisible(WAIT);
    };
    await openDock();
    const dockNotice = dock.getByTestId("interview-gate-notice");
    await expect(dockNotice).toBeVisible(WAIT);
    await expect(dockNotice).toContainText("is still getting to know you");
    await expect(dock.getByTestId("dock-chat")).toHaveCount(0);
    await reviewScreen(page, "0035-gate-dock", {
      root: '[data-testid="right-dock"]',
      touch: '[data-testid="interview-gate-notice"]',
    });
    await dockNotice.getByTestId("interview-gate-continue").click();
    await expect(page).toHaveURL(welcome(bot.id), WAIT);
    await expect(page.getByTestId("onboarding-stage")).toBeVisible(WAIT);

    // ---- The chat window: the notice; its action opens the interview conversation in the same window.
    await page.goto(windowUrl);
    const win = page.getByTestId("agent-window");
    const winNotice = win.getByTestId("interview-gate-notice");
    await expect(winNotice).toBeVisible(WAIT);
    await expect(win.getByTestId("agent-chat")).toHaveCount(0);
    await reviewScreen(page, "0035-gate-window", {
      root: '[data-testid="agent-window"]',
      touch: '[data-testid="interview-gate-notice"]',
    });
    await winNotice.getByTestId("interview-gate-continue").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/c/${bot.dmId}?window=1`, WAIT);
    await expect(win.locator(`[data-testid="agent-chat"][data-chat-id="${bot.dmId}"]`)).toBeVisible(WAIT);

    // ---- The second chat's own route lands on the stage.
    await landsOnStage(page, `/agent/${bot.id}/c/${second}`, bot.id);

    // ---- Quick chat: the notice instead of its composer; in a browser its action opens the stage.
    await page.goto(`${BASE_URL}/agent/quick`);
    const quick = page.getByTestId("quick-chat");
    const quickNotice = quick.getByTestId("interview-gate-notice");
    await expect(quickNotice).toBeVisible(WAIT);
    await expect(quick.getByTestId("composer")).toHaveCount(0);
    // The compact card (168 px) keeps the whole action in view.
    const card = await quick.boundingBox();
    const action = await quickNotice.getByTestId("interview-gate-continue").boundingBox();
    expect(card && action, "quick chat and its action are laid out").toBeTruthy();
    if (card && action) expect(action.y + action.height).toBeLessThanOrEqual(card.y + card.height);
    await reviewScreen(page, "0035-gate-quick", {
      root: '[data-testid="quick-chat"]',
      touch: '[data-testid="interview-gate-notice"]',
    });
    await quickNotice.getByTestId("interview-gate-continue").click();
    await expect(page).toHaveURL(welcome(bot.id), WAIT);

    // ---- The interview ends: after a reload every surface shows the chat again.
    expect(await endInterview(bot.id, "done")).toBe("done");
    await openDock();
    await expect(dock.getByTestId("dock-chat")).toBeVisible(WAIT);
    await expect(dock.getByTestId("interview-gate-notice")).toHaveCount(0);
    await page.goto(windowUrl);
    await expect(win.locator(`[data-testid="agent-chat"][data-chat-id="${second}"]`)).toBeVisible(WAIT);
    await expect(page.getByTestId("interview-gate-notice")).toHaveCount(0);
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${second}`);
    await expect(page.locator(`[data-testid="agent-chat"][data-chat-id="${second}"]`)).toBeVisible(WAIT);
    await expect(page).toHaveURL(new RegExp(`/agent/${bot.id}/c/${second}`));
    await page.goto(`${BASE_URL}/agent/quick`);
    await expect(quick.getByTestId("composer")).toBeVisible(WAIT);
    await expect(page.getByTestId("interview-gate-notice")).toHaveCount(0);

    // ---- D-18: an agent with no interview row is never redirected; its one-time offer and decline still work.
    await asSuperuser("delete from app.agent_onboarding where agent_id = $1", [bot.id]);
    expect(await onboarding(sam, bot.id)).toEqual({ status: null, conversationId: null, offered: true });
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-section")).toBeVisible(WAIT);
    await expect(page.getByTestId("onboarding-stage")).toHaveCount(0);
    await expect(page).not.toHaveURL(/\/welcome/);
    const dm = await openDm(page, bot);
    const offer = dm.getByTestId("interview-offer");
    await expect(offer).toBeVisible(WAIT);
    await dm.getByTestId("interview-not-now").click();
    await expect(offer).toHaveCount(0, WAIT);
    expect((await onboarding(sam, bot.id)).status).toBe("skipped");
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${second}`);
    await expect(page.locator(`[data-testid="agent-chat"][data-chat-id="${second}"]`)).toBeVisible(WAIT);

    // ---- D-20: once a profile was confirmed, a `/perfil` re-run never locks the agent.
    await confirmProfile(sam, bot.id);
    await restartInterview(page, sam, bot);
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${second}`);
    await expect(page.locator(`[data-testid="agent-chat"][data-chat-id="${second}"]`)).toBeVisible(WAIT);
    await expect(page).toHaveURL(new RegExp(`/agent/${bot.id}/c/${second}`));
    await page.goto(`${BASE_URL}/agent/${bot.id}/scheduled`);
    await expect(page.locator('[data-testid="agent-page"]').first()).toBeVisible(WAIT);
    await expect(page).toHaveURL(new RegExp(`/agent/${bot.id}/scheduled`));
    await openDock();
    await expect(dock.getByTestId("dock-chat")).toBeVisible(WAIT);
    await page.goto(windowUrl);
    await expect(win.locator(`[data-testid="agent-chat"][data-chat-id="${second}"]`)).toBeVisible(WAIT);
    await page.goto(`${BASE_URL}/agent/quick`);
    await expect(quick.getByTestId("composer")).toBeVisible(WAIT);
    await expect(page.getByTestId("interview-gate-notice")).toHaveCount(0);
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});
