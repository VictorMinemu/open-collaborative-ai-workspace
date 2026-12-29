import { expect, test } from "@playwright/test";
import type { OnboardingState } from "../../packages/contracts/src/onboarding";
import { openAs, SAM } from "../support/actors";
import { agentMessages, samApi, send, startCell } from "../support/agent-section";
import { freshPersonalBot, openPersonalAgentChat } from "../support/bot-tools";
import type { MentionPayload } from "../support/fake-cell-plugin";
import { turnContextSuffix } from "../support/fake-cell-plugin";
import { endInterview } from "../support/interview-seed";

/**
 * 35-16 (D-16, the fixtures rule): the shared interview seed helper in the real stack. An interview ended by
 * `endInterview` (the guarded e2e superuser) gives a normal agent: the owner reads `skipped`, the next DM turn carries
 * no onboarding block and the DM shows no interview strip.
 */

const seedReply = (m: MentionPayload) => `Seed: ${m.message.text}${turnContextSuffix(m)}`;

test("an interview ended by the seed helper leaves a normal agent", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const { sam, samId } = await samApi();
  const bot = await freshPersonalBot(SAM, samId);
  const onboarding = async () => {
    const res = await sam.get(`/api/v1/agents/${bot.id}/onboarding`);
    expect(res.ok(), `onboarding of ${bot.id}: ${res.status()}`).toBe(true);
    return (await res.json()) as OnboardingState;
  };
  expect((await onboarding()).status, "the create starts the interview").toBe("running");

  expect(await endInterview(bot.id)).toBe("skipped");
  expect((await onboarding()).status).toBe("skipped");
  // Idempotent: an ended row stays as it is.
  expect(await endInterview(bot.id, "done")).toBe("skipped");

  const cell = await startCell({ replyText: seedReply });
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    await expect(page.getByTestId("interview-strip")).toHaveCount(0);
    await send(page, "hello after the seed");
    const reply = agentMessages(page, "Seed: hello after the seed").last();
    await expect(reply).toBeVisible({ timeout: 30_000 });
    await expect(reply).toContainText("[memory:");
    await expect(reply).not.toContainText("[onboarding:");
    await expect(page.getByTestId("interview-strip")).toHaveCount(0);
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});
