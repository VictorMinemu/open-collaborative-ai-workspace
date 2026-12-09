import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import {
  agentMessages,
  agentReply,
  chatIdOf,
  freshPersonalAgent,
  sendAndAwaitReply,
} from "../support/agent-section";
import { cellToken } from "../support/bot-tools";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL } from "./env";

/**
 * The Agent section (07.23, AGS-01, AGS-02; UI-SPEC § Routes, § 1, § 5.8). The web tracer: a member clicks Agent in the
 * main navigation and lands on their personal agent's newest chat (its first chat, the DM), sends a message there and
 * gets the agent's reply (fake cell); New chat creates a chat on the first send, the URL becomes the new chat's and
 * the reply lands there; the old DM URL still renders the DM view (its redirect comes with plan 25). Plan 33 expands
 * this spec with the reviewed `0723-*` screenshots at 390 and 1440.
 */

test.describe.configure({ mode: "serial" });

test("tracer: Agent opens the newest chat, a message gets the reply, and New chat creates a chat on the first send", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens come with plan 33");
  test.setTimeout(150_000);
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");

  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  const agent = await freshPersonalAgent(SAM, samId);

  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    replyText: agentReply,
  });
  await plugin.start();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;

    // ---- Agent in the nav → the agent's newest chat: its first chat (the DM), open beside the list
    await page.getByTestId("nav-agent").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`, { timeout: 15_000 });
    await expect(page.getByTestId("nav-agent")).toHaveAttribute("aria-current", "page");
    const firstRow = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${agent.dmId}"]`);
    await expect(firstRow.getByRole("link")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");
    await expect(page.getByTestId("dm-intro")).toBeVisible();

    // ---- A message in the open chat gets the agent's reply
    await sendAndAwaitReply(page, "Hello agent");

    // ---- New chat: created by its first message; the URL becomes the new chat's and the reply lands there
    await page.getByTestId("agent-new-chat").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/new`);
    const screen = page.getByTestId("agent-new-chat-screen");
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("heading", { name: /^New chat with / })).toBeVisible();
    await sendAndAwaitReply(page, "Plan the Q1 launch");
    await expect(page).toHaveURL(new RegExp(`/agent/${agent.id}/c/[0-9a-f-]{36}$`));
    const newId = chatIdOf(page);
    expect(newId).not.toBeNull();
    expect(newId).not.toBe(agent.dmId);
    await expect(page.getByTestId("agent-chat-intro")).toBeVisible();
    // The new chat carries only its own exchange (D-02: its own context).
    await expect(agentMessages(page, "On it: Hello agent")).toHaveCount(0);
    const newRow = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${newId}"]`);
    await expect(newRow.getByRole("link")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("agent-chat-row")).toHaveCount(2);

    // ---- The old DM URL still renders the DM view (no redirect yet: plan 25)
    await page.goto(`${BASE_URL}/chat/dm/${agent.dmId}`);
    await expect(page.getByTestId("dm-view")).toBeVisible();
    await expect(agentMessages(page, "On it: Hello agent")).toBeVisible();
  } finally {
    await sam.context.close();
    await plugin.stop();
  }
});
