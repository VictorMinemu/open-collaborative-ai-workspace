import { randomUUID } from "node:crypto";
import { type Browser, expect, type TestInfo, test } from "@playwright/test";
import { shot } from "../tests/env";
import { BASE_URL, createChannel } from "./actors";
import { heldTurn, pinToRight } from "./agent-dock";
import { taskCards } from "./bot-tasks";
import { freshTeamBot } from "./bot-tools";
import { messageRow, postAs } from "./chat";
import { botChat } from "./chat-ergonomics";
import { expectRevokedChannel } from "./chmu-access-loss";
import { agentProfiles, observed, profileName } from "./chmu-agent-world";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";
import { openDraft } from "./delg-transfer";
import { workspace } from "./files-activity";
import { askAgent, controlledCell, replyAndFinish } from "./files-turns";

export async function contextScenario({ browser }: { browser: Browser }, info: TestInfo) {
  const f = await botChat(browser, { autoDone: true });
  const { nova, admin, page, cell, samId } = f;
  page.setDefaultTimeout(16000);
  try {
    const name = "weekly-" + randomUUID().slice(0, 7);
    const channel = await createChannel(admin, name, "private");
    await postAs(admin, channel, "This week’s checklist");
    const path = `/api/v1/channels/${channel}/members`;
    await pinToRight(page, nova.id, nova.dmId);
    let index = 0;
    for (const profile of agentProfiles(info.project.name))
      await test.step(profileName(profile), async () => {
        expect((await admin.post(path, { data: { kind: "user", id: samId } })).ok()).toBe(true);
        const dock = page.getByTestId("right-dock");
        const open = async () => {
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await page.goto(BASE_URL + "/chat/" + channel);
          await applyProfile(page, profile);
          if (profile.width < 768) await page.getByTestId("pinned-chat-button").click();
          else if (profile.width < 1280) await page.getByTestId("dock-expand").click();
          await expect(dock).toBeVisible();
        };
        await open();
        const suggestion = dock.getByTestId("ask-context-suggestion");
        const composer = dock.getByTestId("composer");
        const chip = dock.getByTestId("context-chip");
        await expect(suggestion).toHaveAttribute("data-kind", "channel");
        await suggestion.press("Enter");
        await expectAgentFit(page, chip);
        await expectAgentFocus(composer);
        await chip.getByTestId("context-chip-remove").press("Enter");
        await expect(chip).toHaveCount(0);
        await expectAgentFocus(composer);
        await suggestion.click();
        const question = "Prepare the checklist " + String(++index);
        await composer.fill(question);
        await composer.press("Enter");
        const turn = await heldTurn(cell, nova.id, question);
        expect(turn.aboutContext?.map((r) => r.kind)).toEqual(["channel"]);
        await cell.completeHeld(turn, "The checklist is ready.");
        await expect(dock.getByTestId("context-ref-chip").last()).toHaveAttribute("data-readable", "true");
        observed(info, profile, "context");
        await open();
        await suggestion.click();
        await expect(chip).toHaveCount(1);
        await expect(page.getByTestId("channel-title")).toHaveText(name);
        await expect(chip).toContainText(name);
        // A loaded channel title alone cannot prove a live subscription. Deliver
        // another member’s message after history has mounted behind the dock.
        const pane = page.getByTestId("channel-view");
        await expect(pane.getByTestId("message").last()).toHaveCount(1);
        const live = await postAs(admin, channel, "Checklist revision " + index);
        await expect(messageRow(pane, live.id)).toContainText(live.body);
        expect((await admin.delete(path + "/user/" + samId)).ok()).toBe(true);
        // Revocation alone must clear every cached name before a retry can refresh it.
        await expectRevokedChannel(page, name);
        await expect(messageRow(page, live.id)).toHaveCount(0);
        await expect(chip).toContainText("unavailable context 1");
        await expect(suggestion).toHaveCount(0);
        await expect(dock.locator('a[data-testid="context-ref-chip"]')).toHaveCount(0);
        const retry = "Update that checklist";
        await composer.fill(retry);
        const reply = page.waitForResponse(
          (r) =>
            r.url().endsWith("/conversations/" + nova.dmId + "/messages") && r.request().method() === "POST",
        );
        await composer.press("Enter");
        expect((await reply).ok()).toBe(false);
        await expect(dock.getByTestId("context-unreadable")).toBeVisible();
        await expect(composer).toHaveValue(retry);
        await expect(chip).toContainText("unavailable context 1");
        await expect(suggestion).toHaveCount(0);
        await expect(dock.locator('a[data-testid="context-ref-chip"]')).toHaveCount(0);
        const unavailable = dock.getByTestId("context-ref-chip").last();
        await expect(unavailable).toHaveAttribute("data-readable", "false");
        await expect(unavailable).toHaveText("About a conversation you can't open");
        await expect
          .poll(() =>
            unavailable.evaluate((chip) => {
              const label = chip.querySelector("span");
              return (
                !!label &&
                label.scrollWidth <= label.clientWidth + 1 &&
                label.scrollHeight <= label.clientHeight + 1 &&
                chip.scrollHeight <= chip.clientHeight + 1
              );
            }),
          )
          .toBe(true);
        await expectRevokedChannel(page, name);
        await expectAgentFocus(composer);
        await expectAgentFit(page, dock);
        if (profile.width === 768) await shot(page, "A/context-denied");
        if (profile.width === 1279) await shot(page, "A/context-stale");
        await chip.getByTestId("context-chip-remove").click();
        await expectAgentFocus(composer);
        await composer.clear();
        observed(info, profile, "stale-member");
      });
  } finally {
    await f.finish();
  }
}

export function integrationScenarios() {
  test("review a real hand-off without sending, then stop a waiting task through its own card", async ({
    browser,
  }, info) => {
    const s = await workspace(browser, "chmu-handoff");
    const { page, admin, api, bot } = s;
    const cell = await controlledCell();
    page.setDefaultTimeout(18000);
    try {
      const team = await freshTeamBot(admin, "Records desk " + randomUUID().slice(0, 6));
      await cell.ackAll();
      let n = 0;
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          const goal = "Check the report " + String(++n);
          const t = await askAgent(cell, api, bot.dmId, goal);
          const link = { agentId: t.agent.id, eventId: t.eventId };
          const start = await cell.request<{ ok: boolean }>("POST", "/tasks/start", { ...link, goal });
          expect(start.body.ok).toBe(true);
          const next = await cell.request<{ ok: boolean }>("POST", "/tasks/continue", {
            ...link,
            progress: "Read the outline",
            nextStep: "Check the totals",
            afterSeconds: 600,
          });
          expect(next.body.ok).toBe(true);
          await replyAndFinish(cell, t, "I will check the totals.");
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await page.goto(BASE_URL + `/agent/${bot.id}/c/${bot.dmId}`);
          await applyProfile(page, profile);
          const card = taskCards(page).filter({ hasText: goal }).last();
          await expect(card.getByTestId("task-waiting")).toBeVisible();
          await expectAgentFit(page, card);
          const menu = page.getByTestId("agent-chat-menu-button");
          const changes: string[] = [];
          const track = (r: import("@playwright/test").Request) => {
            const path = new URL(r.url()).pathname;
            if (path.startsWith("/api/v1/transfers/")) changes.push(path);
          };
          page.on("request", track);
          try {
            const dialog = await openDraft(page, "handoff", team);
            const input = dialog.getByRole("textbox", { name: "Message to share" });
            const summary = "Check only the last two totals.";
            await input.fill(summary);
            await dialog.getByRole("button", { name: "Review hand-off" }).click();
            await expect(dialog.getByTestId("transfer-text")).toHaveText(summary);
            await expect(dialog).not.toContainText(goal);
            await expectAgentFit(page, dialog);
            await page.keyboard.press("Escape");
            await expect(dialog).toHaveCount(0);
            await expectAgentFocus(menu);
            await expect.poll(() => changes.includes("/api/v1/transfers/cancel")).toBe(true);
            expect(changes.includes("/api/v1/transfers/confirm")).toBe(false);
          } finally {
            page.off("request", track);
          }
          observed(info, profile, "delegation");
          const stop = card.getByTestId("task-stop");
          await stop.focus();
          await keyboardRoundTrip(page, stop);
          await stop.press("Enter");
          await expect(stop).toHaveCount(0);
          await expect(card).toContainText("Stopped");
          await expect(card.getByTestId("task-next")).toHaveCount(0);
          // The stop action disappears. Retain the reader's place on this task's final status.
          await expect(card.locator(":focus")).toContainText("Stopped");
          observed(info, profile, "task-card");
        });
    } finally {
      await cell.stop();
      await s.close();
    }
  });
}
