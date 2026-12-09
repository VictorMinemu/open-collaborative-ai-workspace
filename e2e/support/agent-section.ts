import { expect, type Locator, type Page } from "@playwright/test";
import type { Actor } from "./actors";
import { freshPersonalBot } from "./bot-tools";
import type { MentionPayload } from "./fake-cell-plugin";

/**
 * Helpers for the Agent section specs (07.23, e2e/tests/agent-section.spec.ts): a member's personal agent created
 * through the API, the fake cell's reply text, and waiting for that reply in the open chat.
 */

/** The member's only personal agent, recreated (no chats from an earlier run), and its first chat (its DM). */
export async function freshPersonalAgent(user: Actor, userId: string): Promise<{ id: string; dmId: string }> {
  return freshPersonalBot(user, userId);
}

/** What the fake cell answers in an agent chat: the message it got, so a reply proves which message it read. */
export const agentReply = (m: MentionPayload) => `On it: ${m.message.text}`;

/** The section's chat id in the current URL (`/agent/<botId>/c/<chatId>`), or null. */
export function chatIdOf(page: Page): string | null {
  return new URL(page.url()).pathname.match(/^\/agent\/[0-9a-f-]{36}\/c\/([0-9a-f-]{36})$/)?.[1] ?? null;
}

/** The agent's messages in the open chat containing `text`. */
export function agentMessages(page: Page, text: string): Locator {
  return page.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: text });
}

/** Types `text` in the open composer, sends it, and waits for the agent's reply to that very message. */
export async function sendAndAwaitReply(page: Page, text: string): Promise<void> {
  const box = page.getByTestId("composer");
  await box.click();
  await box.fill(text);
  await box.press("Enter");
  await expect(agentMessages(page, `On it: ${text}`).last()).toBeVisible({ timeout: 20_000 });
}
