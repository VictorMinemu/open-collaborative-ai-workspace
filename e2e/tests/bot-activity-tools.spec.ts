import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { BASE_URL } from "../support/actors";
import { pinToRight } from "../support/agent-dock";
import { freshTeamBot } from "../support/bot-tools";
import { freshChannel } from "../support/chat";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { captureThemes, workspace } from "../support/files-activity";
import { askBeforeCreating, ledgerCall, ledgerFor } from "../support/files-connectors";
import { askAgent, controlledCell, replyAndFinish } from "../support/files-turns";

/** A full navigation starts a new query cache. Assert the correct history before checking hydrated UI. */
async function showHistory(page: Page, conversationId: string, url?: string) {
  const [history] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        new URL(res.url()).pathname === `/api/v1/conversations/${conversationId}/messages`,
    ),
    url ? page.goto(url) : page.reload(),
  ]);
  expect(history.status()).toBe(200);
}

const thought = "I compared the invoice list with the March notes before preparing the April draft.";
async function report(cell: FakeCellPlugin, turn: MentionPayload, data: Record<string, unknown>) {
  const res = await cell.request("POST", "/turns/" + turn.eventId + "/activity", {
    agentId: turn.agent.id,
    ...data,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
async function step(
  cell: FakeCellPlugin,
  turn: MentionPayload,
  tool: string,
  outcome: "ok" | "error" | "blocked" = "ok",
) {
  expect(turn.turn?.tools).toContain(tool);
  const call = { tool, toolCallId: randomUUID() };
  await report(cell, turn, { ...call, phase: "start" });
  await report(cell, turn, { ...call, phase: "end", outcome, durationMs: 800 });
}

test("Nova reports one live turn at a time in the dock, window and chat and keeps a private review", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const space = await workspace(browser, "activity");
  const { page, bot, api, project } = space;
  const cell = await controlledCell();
  const line = '[data-testid="agent-activity"]';
  const row = '[data-testid="bot-activity-row"]';
  const phrase = "Calling Holded · list_invoices";
  const mobile = project === "mobile";
  try {
    const { server } = await ledgerFor(space, "Holded");
    await askBeforeCreating(api, server);
    expect(
      (await api.patch("/api/v1/agents/" + bot.id + "/capabilities", { data: { internet: true } })).ok(),
    ).toBe(true);
    await cell.ackAll();
    await pinToRight(page, bot.id, bot.dmId);
    await page.goto(BASE_URL + "/chat");
    if (mobile) await page.getByTestId("pinned-chat-button").click();
    await expect(page.getByTestId("right-dock")).toBeVisible();
    for (const view of ["dock", "window", "header"] as const) {
      if (view === "window") {
        await page.goto(BASE_URL + "/agent/c/" + bot.dmId + "?window=1");
        await expect(page.getByTestId("agent-window")).toBeVisible();
      }
      if (view === "header") {
        await showHistory(page, bot.dmId, `${BASE_URL}/agent/${bot.id}/c/${bot.dmId}`);
        await expect(page.getByTestId("composer").first()).toBeVisible();
      }
      const turn = await askAgent(
        cell,
        api,
        bot.dmId,
        {
          dock: "Check our open invoices.",
          window: "Which invoices are due this week?",
          header: "Compare March with the notes and draft the next invoice.",
        }[view],
      );
      await cell.typing(turn);
      if (view === "header") {
        await step(cell, turn, "ocw_web_search");
        await step(cell, turn, "ocw_memory_read");
        await report(cell, turn, { phase: "reasoning", text: thought, durationMs: 8000 });
      }
      const call = ledgerCall(cell, turn, server, "list_invoices", "review-live");
      const activity = page.locator(line);
      await expect(activity).toContainText(phrase, { timeout: 12000 });
      await expect(activity).toHaveAttribute(
        "data-variant",
        view === "window" ? "inline" : view === "dock" || mobile ? "strip" : "line",
      );
      await expect(activity.getByTestId("turn-stop")).toBeVisible();
      await expect(activity.getByTestId("agent-activity-timer")).toHaveText(/· [1-9]\d* s/);
      await captureThemes(page, "activity-line-" + view, line);
      if (view === "header") {
        await expect(page.locator(row)).toContainText("list_invoices");
        await expect(page.locator(row).getByTestId("agent-activity-timer")).toBeVisible();
      }
      const called = await call;
      expect(called.status, JSON.stringify(called.body)).toBe(200);
      expect(called.body.content).toContain("2701");
      if (view !== "header") {
        await replyAndFinish(
          cell,
          turn,
          view === "dock" ? "Four invoices are open." : "Two are due on Friday.",
        );
        await expect(activity).toHaveCount(0);
        continue;
      }
      await step(cell, turn, "ocw_http_request", "error");
      await step(cell, turn, "ocw_file_send", "blocked");
      const held = await ledgerCall(cell, turn, server, "create_invoice", "April");
      expect(held.status, JSON.stringify(held.body)).toBe(409);
      expect(held.body.error?.code).toMatch(/approval_required|approval_pending/);
      await expect(activity).toContainText("Waiting for approval");
      await expect(page.getByTestId("agent-card").last()).toBeVisible();
      await captureThemes(page, "activity-waiting", line);
      const reply = await replyAndFinish(cell, turn, "The April draft is ready for your approval.");
      await showHistory(page, bot.dmId);
      const root = '[data-message-id="' + reply.messageId + '"] [data-testid="bot-activity"]';
      const panel = page.locator(root);
      const toggle = panel.getByTestId("bot-activity-toggle");
      await expect(toggle).toHaveText(/Used 6 tools.*2 failed/);
      await toggle.scrollIntoViewIfNeeded();
      await captureThemes(page, "activity-collapsed", root);
      await toggle.click();
      await expect(panel.getByTestId("activity-step")).toHaveCount(6);
      await expect(panel.getByTestId("activity-step-approval")).toHaveText("View request");
      await panel.scrollIntoViewIfNeeded();
      await captureThemes(page, "activity-expanded", root);
      await panel.locator("summary").filter({ hasText: "Thought for 8 s" }).click();
      await expect(panel.getByText(thought)).toBeVisible();
      await panel.scrollIntoViewIfNeeded();
      await captureThemes(page, "activity-thought", root);
      await panel.getByTestId("activity-step-approval").click();
      await expect(page.getByTestId("agent-card").last()).toBeInViewport();
    }
  } finally {
    await cell.stop();
    await space.close();
  }
});

test("a shared channel shows the bot's steps without private reasoning", async ({ browser }) => {
  test.setTimeout(110000);
  const { admin, api, page, close } = await workspace(browser, "activity-channel");
  const cell = await controlledCell();
  try {
    const name = "Nova" + randomUUID().slice(-4);
    const agentId = await freshTeamBot(admin, name);
    expect(
      (await admin.patch("/api/v1/agents/" + agentId + "/capabilities", { data: { internet: true } })).ok(),
    ).toBe(true);
    await cell.ackAll();
    const channel = await freshChannel(admin, [api], "sales");
    const joined = await admin.post("/api/v1/channels/" + channel.id + "/members", {
      data: { kind: "agent", id: agentId },
    });
    expect(joined.ok()).toBe(true);
    await page.goto(BASE_URL + "/chat/" + channel.id);
    const turn = await askAgent(cell, api, channel.id, "@" + name + " Review the regional summary.", agentId);
    await showHistory(page, channel.id, `${BASE_URL}/chat/${channel.id}?thread=${turn.message.id}`);
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    const live = '[data-testid="thread-panel"] [data-testid="bot-activity-row"]';
    await cell.typing(turn);
    const search = { tool: "ocw_web_search", toolCallId: randomUUID() };
    await report(cell, turn, { ...search, phase: "start" });
    await expect(page.locator(live).getByTestId("turn-stop")).toBeVisible();
    await expect(page.locator(live).getByTestId("agent-activity-timer")).toBeVisible();
    await captureThemes(page, "activity-live-row", live);
    await report(cell, turn, { ...search, phase: "end", outcome: "ok", durationMs: 3000 });
    await step(cell, turn, "ocw_web_read");
    await report(cell, turn, { phase: "reasoning", text: thought, durationMs: 8000 });
    const reply = await replyAndFinish(cell, turn, "The regional totals agree with the March report.");
    await showHistory(page, channel.id);
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    const root =
      '[data-testid="thread-panel"] [data-message-id="' + reply.messageId + '"] [data-testid="bot-activity"]';
    const panel = page.locator(root);
    await panel.getByTestId("bot-activity-toggle").click();
    await expect(panel.getByTestId("activity-step")).toHaveCount(2);
    await expect(panel.getByTestId("activity-thought")).toHaveCount(0);
    await expect(page.getByText(thought)).toHaveCount(0);
    await captureThemes(page, "activity-channel", root);
  } finally {
    await cell.stop();
    await close();
  }
});
