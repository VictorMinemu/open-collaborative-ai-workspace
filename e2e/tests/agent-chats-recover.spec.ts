import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, openAs, SAM } from "../support/actors";
import {
  agentMessages,
  answeredChat,
  chatIdOf,
  messagesOf,
  newChat,
  reviewScreen,
  send,
  startCell,
  tagOf,
} from "../support/agent-section";
import { canRestartApi, freezeApi, killApi, startApi, thawApi } from "../support/api-process";
import { askQuestion, samWithFreshAgent } from "../support/approvals-notices";
import { cellToken } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { asSuperuser } from "../support/superuser";
import { ADMIN, shot } from "./env";

/**
 * Chats that recover, name and archive by themselves (ADR-0156), against a real API that really goes away. It is killed
 * in the middle of a chat and started again, and frozen with the socket still open: the page says it is reconnecting,
 * keeps what the person writes and sends it exactly once. A turn whose agent never came back ends with Try again. A
 * company whose only account answers for its bots gets its chats named by the agent itself. A chat is put away and
 * brought back with one tap from the list, the chat and Pending.
 */

test.describe.configure({ mode: "serial" });

const WAIT = { timeout: 30_000 };

async function samAndAgent() {
  const made = await samWithFreshAgent();
  const res = await made.sam.post(`/api/v1/agents/${made.agent.id}/onboarding`, { data: { action: "skip" } });
  expect(res.ok(), `skip the interview: ${res.status()}`).toBe(true);
  return made;
}

const chatUrl = (agentId: string, chatId: string) => `${BASE_URL}/agent/${agentId}/c/${chatId}`;
const rowOf = (page: Page, chatId: string) =>
  page.locator(`[data-testid="agent-chat-row"][data-chat-id="${chatId}"]`);
const notice = (page: Page) => page.getByTestId("connection-notice");

/** How many times Sam's `text` is in the chat, as the API has it. */
const timesSent = async (sam: APIRequestContext, chatId: string, text: string) =>
  (await messagesOf(sam, chatId)).filter((m) => m.authorKind === "user" && m.body === text).length;

/** The list next to the chat on a desktop; on a phone, its own page. */
async function openList(page: Page, agentId: string, project: string): Promise<void> {
  if (project === "mobile") await page.goto(`${BASE_URL}/agent/${agentId}`);
}

test("a server that goes away mid-chat: the page reconnects, and what was written meanwhile arrives once", async ({
  browser,
}, info) => {
  test.skip(!canRestartApi || !cellToken(), "needs the isolated run's own API");
  test.setTimeout(300_000);
  const { sam, agent } = await samAndAgent();
  let cell = await startCell();
  const chatId = await answeredChat(cell, sam, agent.id, "Compare the three supplier contracts");
  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    await page.goto(chatUrl(agent.id, chatId));
    await expect(agentMessages(page, "On it: Compare the three").last()).toBeVisible(WAIT);

    // ---- Killed, as a deploy or a crash does
    killApi();
    await cell.stop();
    await send(page, "Include the delivery times");
    await send(page, "And the payment terms");
    await expect(page.getByTestId("message-waiting")).toHaveCount(2, WAIT);
    await expect(notice(page)).toHaveText("Reconnecting…", WAIT);
    await expect(page.getByText("Request failed")).toHaveCount(0);
    // What was loaded stays: the open chat and, on a desktop, the list next to it.
    await expect(agentMessages(page, "On it: Compare the three")).toBeVisible();
    await expect(page.getByText(/Couldn't load/u)).toHaveCount(0);
    await reviewScreen(page, "0156-reconnecting", { skipChecks: true });

    // A new chat begun meanwhile waits too, also when the person goes back to the first one.
    const phone = info.project.name === "mobile";
    if (phone) await page.getByTestId("agent-back").click();
    await page.getByTestId("agent-new-chat").click();
    await send(page, "Book the flights to Lisbon");
    await expect(page.getByTestId("agent-new-chat-screen").getByTestId("message-waiting")).toBeVisible(WAIT);
    if (phone) await page.getByTestId("agent-back").click();
    await rowOf(page, chatId).getByRole("link").click();
    await expect(page.getByTestId("message-waiting")).toHaveCount(2);

    await startApi();
    cell = await startCell({ afterSeq: cell.lastSeq });
    await expect(notice(page)).toHaveCount(0, { timeout: 60_000 });
    for (const text of ["Include the delivery times", "And the payment terms"]) {
      await expect(agentMessages(page, `On it: ${text}`)).toHaveCount(1, WAIT);
      expect(await timesSent(sam, chatId, text), text).toBe(1);
      await expect(
        page.locator('[data-testid="message"][data-author-kind="user"]').filter({ hasText: text }),
      ).toHaveCount(1);
    }
    await expect(page.getByTestId("message-waiting")).toHaveCount(0);
    await reviewScreen(page, "0156-recovered");
    const chats = await sam.get(`/api/v1/agents/${agent.id}/chats`);
    const { chats: listed } = (await chats.json()) as { chats: Array<{ id: string }> };
    const begun = listed.filter((c) => c.id !== chatId && c.id !== agent.dmId);
    expect(begun).toHaveLength(1);
    expect(await timesSent(sam, begun[0]?.id ?? "", "Book the flights to Lisbon")).toBe(1);
    expect(chatIdOf(page)).toBe(chatId);

    // ---- Frozen: the socket stays open and nobody answers on it
    freezeApi();
    try {
      await expect(notice(page)).toHaveText("Reconnecting…", { timeout: 60_000 });
      await send(page, "Which one is cheapest?");
    } finally {
      thawApi();
    }
    await expect(notice(page)).toHaveCount(0, { timeout: 60_000 });
    await expect(agentMessages(page, "On it: Which one is cheapest?")).toHaveCount(1, { timeout: 60_000 });
    expect(await timesSent(sam, chatId, "Which one is cheapest?")).toBe(1);
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});

test("a turn whose agent never came back ends with Try again, which asks the same message", async ({
  browser,
}, info) => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  test.setTimeout(150_000);
  const { sam, agent } = await samAndAgent();
  const held = new Set<string>();
  const cell = await startCell({ holdAgents: held });
  const chatId = await answeredChat(cell, sam, agent.id, "Compare the three supplier contracts");
  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    held.add(agent.id);
    await page.goto(chatUrl(agent.id, chatId));
    await send(page, "Draft the reply to the cheapest one");
    await expect.poll(() => timesSent(sam, chatId, "Draft the reply to the cheapest one"), WAIT).toBe(1);
    // The sweep needs three silent minutes (its own integration tests); here only its result is written.
    const { rowCount } = await asSuperuser(
      "update app.agent_turns set lost_at = now() where conversation_id = $1 and done_at is null",
      [chatId],
    );
    expect(rowCount).toBe(1);
    await page.reload();
    await expect(page.getByTestId("lost-turn")).toBeVisible(WAIT);
    await reviewScreen(page, "0156-lost-turn");

    held.clear();
    await page.getByTestId("lost-turn-retry").click();
    await expect(agentMessages(page, "On it: Draft the reply to the cheapest one")).toHaveCount(1, WAIT);
    await expect(page.getByTestId("lost-turn")).toHaveCount(0);
    expect(await timesSent(sam, chatId, "Draft the reply to the cheapest one")).toBe(1);
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});

test("one tap archives a chat and brings it back, from the list, the chat and Pending", async ({
  browser,
}, info) => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  test.setTimeout(180_000);
  const { sam, agent } = await samAndAgent();
  const cell = await startCell();
  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    const chatId = await answeredChat(cell, sam, agent.id, "Plan the team offsite");
    const named = await sam.patch(`/api/v1/agent-chats/${chatId}`, { data: { title: "Team offsite" } });
    expect(named.ok()).toBe(true);
    await page.goto(chatUrl(agent.id, agent.dmId));
    await openList(page, agent.id, info.project.name);

    // ---- From the list; the agent's first chat has no such button
    const row = rowOf(page, chatId);
    await expect(row).toBeVisible(WAIT);
    await expect(rowOf(page, agent.dmId).getByTestId("agent-row-archive-button")).toHaveCount(0);
    await reviewScreen(page, "0156-archive-row");
    await row.hover();
    await shot(page, `0156-archive-row-hover-${tagOf(info.project.name)}`);
    await row.getByTestId("agent-row-archive-button").click();
    await expect(row).toHaveCount(0);

    // ---- Back from the end of the list
    await page.getByTestId("agent-archived-toggle").click();
    const put = page.getByTestId("agent-archived-list").locator(`[data-chat-id="${chatId}"]`);
    await expect(put).toBeVisible(WAIT);
    await reviewScreen(page, "0156-archived-list");
    await put.hover();
    await put.getByTestId("agent-row-archive-button").click();
    await expect(put).toHaveCount(0);
    await expect(row).toBeVisible();

    // ---- From the chat itself
    await page.goto(chatUrl(agent.id, chatId));
    const button = page.getByTestId("agent-chat-archive-button");
    await expect(button).toHaveAccessibleName(/^Archive /u);
    await reviewScreen(page, "0156-archive-header");
    await button.click();
    await expect
      .poll(
        async () =>
          ((await (await sam.get(`/api/v1/agent-chats/${chatId}`)).json()) as { archived: boolean }).archived,
      )
      .toBe(true);
    await page.goto(chatUrl(agent.id, chatId));
    await expect(button).toHaveAccessibleName(/^Restore /u);
    await button.click();
    await expect(button).toHaveAccessibleName(/^Archive /u);

    // ---- From Pending: the question leaves with its chat, and a new one brings both back
    const ask = (question: string) =>
      askQuestion(sam, { cell, agentId: agent.id, chatId, question, options: ["May", "June"] });
    await ask("Which month?");
    await page.goto(`${BASE_URL}/agent/approvals`);
    await expect(page.getByText("Which month?").first()).toBeVisible(WAIT);
    await page.getByTestId("approval-item-archive").scrollIntoViewIfNeeded();
    await reviewScreen(page, "0156-archive-pending");
    await page.getByTestId("approval-item-archive").click();
    await expect(page.getByTestId("approval-item-archive")).toHaveCount(0, WAIT);
    await page.goto(chatUrl(agent.id, agent.dmId));
    await openList(page, agent.id, info.project.name);
    await expect(rowOf(page, agent.dmId)).toBeVisible(WAIT);
    await expect(row).toHaveCount(0);
    await ask("Which city?");
    await expect(row).toBeVisible(WAIT);
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});

test("a company with only bot accounts: the agent names the chat; with none, the admin is told", async ({
  browser,
}, info) => {
  test.skip(!canRestartApi || !cellToken(), "needs the isolated run's own API");
  test.setTimeout(240_000);
  const { sam, agent } = await samAndAgent();
  let cell: FakeCellPlugin | null = null;
  try {
    // Nobody but the bots has a model from here on.
    killApi();
    await startApi({ OCW_MODEL_PROVIDER: "" });

    const admin = await openAs(browser, ADMIN, info.project.name);
    try {
      await admin.page.goto(`${BASE_URL}/settings/account-pool`);
      await expect(admin.page.getByTestId("pool-chats-unnamed")).toBeVisible(WAIT);
      await reviewScreen(admin.page, "0156-pool-warning", { touch: '[data-testid="pool-chats-unnamed"]' });
    } finally {
      await admin.context.close();
    }

    cell = await startCell();
    const waiting = await newChat(sam, agent.id, "compare supplier contracts");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      // ---- No model anywhere: the rule's title, never "New chat"
      await openList(page, agent.id, info.project.name);
      if (info.project.name !== "mobile") await page.goto(chatUrl(agent.id, waiting));
      await expect(rowOf(page, waiting)).toContainText("Compare supplier contracts", WAIT);
      await reviewScreen(page, "0156-title-rule");

      // ---- A cell that can: the agent names it
      await cell.stop();
      cell = await startCell({ afterSeq: cell.lastSeq, titleFor: () => "books Supplier contract review" });
      const chatId = await newChat(sam, agent.id, "compare supplier contracts");
      await expect(rowOf(page, chatId)).toContainText("Supplier contract review", WAIT);
      await expect(rowOf(page, chatId).locator('[data-chat-icon="books"]')).toBeVisible();
      expect(cell.titleReports).toContainEqual(
        expect.objectContaining({ conversationId: chatId, status: 200 }),
      );
      await reviewScreen(page, "0156-title-agent");
      expect(chatIdOf(page)).not.toBe(chatId);
    } finally {
      await context.close();
    }
  } finally {
    await cell?.stop();
    await sam.dispose();
    // The next spec needs the run's own API again.
    if (canRestartApi) {
      killApi();
      await startApi();
      await (await apiAs(SAM)).dispose();
    }
  }
});
