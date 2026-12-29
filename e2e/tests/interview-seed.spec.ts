import { expect, test } from "@playwright/test";
import type { OnboardingState } from "../../packages/contracts/src/onboarding";
import { openAs, SAM } from "../support/actors";
import { agentMessages, samApi, send, startCell } from "../support/agent-section";
import { freshPersonalBot, openPersonalAgentChat } from "../support/bot-tools";
import type { MentionPayload } from "../support/fake-cell-plugin";
import { turnContextSuffix } from "../support/fake-cell-plugin";
import { endInterview, expireInterview } from "../support/interview-seed";
import { noticesOf } from "../support/notices";

/**
 * 35-16 (D-16, the fixtures rule): the shared interview seed helper in the real stack. An interview ended by
 * `endInterview` (the guarded e2e superuser) gives a normal agent: the owner reads `skipped`, the next DM turn carries
 * no onboarding block and the DM shows no interview strip. An interview ended by `expireInterview` is the product's own
 * idle end (the `onboarding.sweep`): the owner reads `skipped`, gets one `onboarding.paused` notice for that chat, and an
 * open DM loses its strip without a reload. The sweep's audit (`onboarding.skipped`, reason `idle`) is pinned by
 * apps/api/src/modules/agent/onboarding.int.test.ts ("the onboarding.sweep (app.expire_onboarding) …").
 */

const seedReply = (m: MentionPayload) => `Seed: ${m.message.text}${turnContextSuffix(m)}`;

test("an interview ended by the seed helper leaves a normal agent", async ({ browser }, info) => {
  test.setTimeout(90_000);
  const { sam, samId } = await samApi();
  const bot = await freshPersonalBot(SAM, samId, { interview: "running" });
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

test("an interview expired by the sweep ends on the open page with one paused notice", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const { sam, samId } = await samApi();
  const bot = await freshPersonalBot(SAM, samId, { interview: "running" });
  const cell = await startCell({ replyText: seedReply });
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const strip = page.getByTestId("interview-strip");
    await expect(strip).toBeVisible({ timeout: 20_000 });

    await expireInterview(sam, bot.id);

    // No reload: the realtime `onboarding.updated` takes the strip away.
    await expect(strip).toHaveCount(0, { timeout: 20_000 });
    const state = (await (await sam.get(`/api/v1/agents/${bot.id}/onboarding`)).json()) as OnboardingState;
    expect(state.status).toBe("skipped");
    const paused = (await noticesOf(sam)).filter(
      (n) => n.kind === "onboarding.paused" && n.link?.conversationId === bot.dmId,
    );
    expect(paused, "one paused notice for this interview").toHaveLength(1);
    expect(paused[0]!.body).toContain("/profile");
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
  }
});
