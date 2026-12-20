import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Agent } from "../../packages/contracts/src/agent";
import { CreateAutomationResponse } from "../../packages/contracts/src/automations";
import {
  type FollowUpSource,
  type FollowUpTerms,
  FollowUpView,
} from "../../packages/contracts/src/background";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs } from "../support/actors";
import { addAgent, chatsOf, startCell } from "../support/agent-section";
import {
  createKeychainBasicItem,
  IMAP_PORT,
  MAIL_HOST,
  mailEnabled,
  sendTestMail,
  signAndPost,
  webhookEndpoint,
} from "../support/automation-triggers";
import { addBot, waitBotReady } from "../support/automations";
import {
  advanceBackground,
  agreements,
  captureBackground,
  dateAgreement,
  parsed,
} from "../support/background-work";
import { boardSnapshot, createBoardChannel, createCard } from "../support/board";
import { privateOptions } from "../support/keys-private";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

function watch(source: Exclude<FollowUpSource, { kind: "date" }>, objective: string): FollowUpTerms {
  return {
    ...dateAgreement("2027-09-01"),
    objective,
    source,
    reviewDays: 28,
    reminderDays: 14,
    criteria: [
      {
        id: randomUUID(),
        label: "The request has been processed",
        test: source.kind === "board" ? "card_done" : "event_received",
      },
    ],
  };
}

test.use(privateOptions);

test("confirmed follow-ups use only live board changes, signed events, mail and independent review dates", async ({
  browser,
}, info) => {
  test.setTimeout(230000);
  expect(mailEnabled(), "Run this phase in the isolated GreenMail project").toBe(true);
  const admin = await apiAs(ADMIN);
  const person = {
    name: "Reese Harper",
    email: `supply-${info.project.name}@ocw.test`,
    password: randomUUID(),
  };
  const userId = await ensureMember(admin, person, "admin");
  const api = await apiAs(person);
  const cell = await startCell();
  const { page, context } = await openAs(browser, person, info.project.name);
  try {
    const { id: agentId } = await addAgent(api, "Wren", "sky");
    expect((await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } })).ok()).toBe(
      true,
    );
    const team = await parsed(
      await api.post("/api/v1/agents", {
        data: {
          name: "Supply team",
          username: `supply${randomUUID().slice(0, 7)}`,
          instructions: "Verify delivery dates.",
          modelProvider: "mock",
          modelId: "mock-1",
        },
      }),
      Agent,
    );
    const inbox = await createChannel(api, `delivery-${randomUUID().slice(0, 8)}`, "private");
    await addBot(api, inbox, team.id);
    await waitBotReady(api, team.id);
    const rows = agreements(api, agentId);
    const readTasks = async () =>
      (await asSuperuser("select id from app.bot_tasks where agent_id=$1", [agentId])).rowCount;
    const chats = async () => (await chatsOf(api, agentId)).map((c) => c.id);
    const before = await chats();
    expect(await readTasks()).toBe(0);
    const createFeed = async (name: string, trigger: Record<string, unknown>) =>
      parsed(
        await api.post("/api/v1/automations", {
          data: {
            name,
            agentId: team.id,
            instructions: "Record each inbound request.",
            trigger,
            target: { kind: "channel", conversationId: inbox },
            inbound: {
              action: "post",
              askBot: true,
              config: trigger.kind === "webhook" ? { titlePointer: "/title", threadKeyPointer: "/id" } : {},
            },
          },
        }),
        CreateAutomationResponse,
      );
    const webhook = await createFeed("Shipment updates", { kind: "webhook" });
    const endpoint = await webhookEndpoint(api, webhook.automation.id);
    expect(new URL(endpoint.url).origin).toBe(new URL(API_URL).origin);
    const secret = webhook.webhookSecret;
    if (!secret) throw new Error("Expected a one-time local secret");
    const hook = await rows.start(
      watch({ kind: "webhook", id: webhook.automation.id }, "Check the arrival log"),
    );
    const bad = "UNVERIFIED_0732";
    expect(
      (await signAndPost(endpoint.url, secret, { title: bad, id: "forged" }, { forge: true })).status,
    ).toBe(401);
    expect((await rows.read(hook.id)).history).toEqual([]);
    const record = { title: "Order reached depot", id: randomUUID() };
    const sent = await signAndPost(endpoint.url, secret, record);
    expect(sent.status).toBe(202);
    expect((await signAndPost(endpoint.url, secret, record, { id: sent.id })).status).toBe(200);
    async function ready(id: string, timeout = 40_000) {
      await expect.poll(async () => (await rows.read(id)).status, { timeout }).toBe("ready");
      const latest = await rows.read(id);
      expect(latest.criteria[0]?.outcome).toBe("met");
      expect(latest.history).toHaveLength(1);
      return latest;
    }
    await ready(hook.id);
    expect(
      (
        await asSuperuser("select id from app.messages where conversation_id=$1 and body like $2", [
          inbox,
          `%${bad}%`,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await api.post(`/api/v1/automations/${webhook.automation.id}/pause`)).ok()).toBe(true);
    const revoked = await rows.read(hook.id);
    expect(revoked).toMatchObject({
      source: null,
      sourceLabel: null,
      sourceLink: null,
      history: [{ cause: "event" }],
    });
    expect(
      (
        await api.post(`/api/v1/follow-ups/${hook.id}/decisions`, {
          data: { action: "close", requestId: randomUUID(), expectedVersion: revoked.version },
        })
      ).status(),
    ).toBe(409);
    expect((await admin.get(`/api/v1/follow-ups/${hook.id}`)).status()).toBe(404);

    const address = `warehouse-${randomUUID()}@ocw.test`;
    const key = await createKeychainBasicItem(
      api,
      {
        name: "Supplier inbox",
        hosts: [`${MAIL_HOST}:${IMAP_PORT}`],
        username: address,
        password: randomUUID(),
      },
      person.password,
    );
    const mail = await createFeed("Approved receipts", {
      kind: "mail",
      mailbox: {
        host: MAIL_HOST,
        port: IMAP_PORT,
        folder: "INBOX",
        vaultItemId: key.id,
        pollIntervalMinutes: 5,
      },
    });
    const mailId = mail.automation.id;
    await expect
      .poll(
        async () =>
          (
            await asSuperuser(
              "select id from app.mailboxes where automation_id=$1 and last_polled_at is not null",
              [mailId],
            )
          ).rowCount,
        { timeout: 40000 },
      )
      .toBe(1);
    const watchMail = await rows.start(watch({ kind: "mail", id: mailId }, "Watch for a receipt"));
    const privateContent = "RAW_MESSAGE_0732";
    await sendTestMail(address, { subject: "Local receipt", text: privateContent });
    expect(
      (
        await asSuperuser(
          "update app.mailboxes set next_poll_at=now() where automation_id=$1 and owner_user_id=$2",
          [mailId, userId],
        )
      ).rowCount,
    ).toBe(1);
    // The real mailbox tick runs once a minute. Give it the same window as
    // the existing automation trigger journey, including the follow-up job.
    const arrived = await ready(watchMail.id, 120_000);
    for (const hidden of [address, privateContent, "Local receipt"])
      expect(JSON.stringify(arrived)).not.toContain(hidden);
    expect((await rows.decide(arrived, "close")).status).toBe("closed");
    const board = await createBoardChannel(api, { visibility: "private" });
    const card = await createCard(api, board.id, { title: "Confirm shipment" });
    const done = (await boardSnapshot(api, board.id)).columns.find((c) => c.category === "done");
    if (!done) throw new Error("Missing completed column");
    const tracker = await rows.start(
      watch({ kind: "board", id: card.messageId }, "Verify that the board shows completion"),
    );
    const edited = await api.patch(`/api/v1/boards/${board.id}/cards/${card.messageId}`, {
      data: { expectedVersion: card.version, move: { columnId: done.id, afterCardId: null } },
    });
    expect(edited.ok()).toBe(true);
    const verified = await ready(tracker.id);
    expect(verified.sourceVersion).toBe(String(card.version + 1));
    expect((await rows.decide(verified, "close")).status).toBe("closed");

    const clock = await advanceBackground(api, agentId, 0);
    const dates = `${BASE_URL}/agent/${agentId}/follow-ups`;
    await page.goto(dates);
    const add = page.getByRole("button", { name: "New follow-up" });
    await add.focus();
    await add.press("Enter");
    const dialog = page.getByRole("dialog", { name: "New follow-up" });
    const title =
      "Check the supplier response before the next purchasing review and confirm whether delivery to the receiving team is still on schedule";
    await dialog.getByLabel("Outcome to follow").fill(title);
    await dialog
      .getByLabel("Date to check")
      .fill(new Date(clock.getTime() + 13 * 86400000).toISOString().slice(0, 10));
    await dialog.getByLabel("Time zone").fill("UTC");
    await dialog.getByLabel("Review every (days)").fill("14");
    await dialog.getByLabel("Remind every (days)").fill("7");
    await dialog.getByLabel("Criterion 1").fill("The purchasing lead has reviewed the signed response");
    await dialog.getByLabel("Evidence rule").selectOption("review");
    await expect(dialog.getByLabel("Ask me before closing")).toBeChecked();
    await captureBackground(page, "follow-edit", '[role="dialog"]');
    const created = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith(`/api/v1/background/${agentId}/follow-ups`),
    );
    await dialog.getByRole("button", { name: "Review follow-up" }).click();
    const draft = FollowUpView.parse(await (await created).json());
    expect(draft.status).toBe("draft");
    await page.getByRole("button", { name: "Start following" }).click();
    const article = page.locator("[data-testid=agent-page] article").filter({ hasText: title });
    const root = "[data-testid=agent-page] article";
    const titleHeading = article.getByRole("heading", { name: title, exact: true });
    await expect(article.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect(titleHeading).toBeFocused();
    await captureBackground(page, "follow-active", root);
    const count = async () =>
      (
        await asSuperuser(
          "select id from app.notices where user_id=$1 and link_ref_id=$2 and kind='follow_up.due'",
          [userId, draft.id],
        )
      ).rowCount;
    await advanceBackground(api, agentId, 8 * 1440);
    expect(await count()).toBe(1);
    expect(await readTasks()).toBe(0);
    // The background reminder updated the agreement while the user was reading it.
    // Re-read the result and make an explicit decision on that revision.
    await page.getByRole("button", { name: "Refresh follow-up", exact: true }).click();
    await expect(article.getByText("Reminder · Needs review", { exact: true })).toBeVisible();
    await article.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(article.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await expect(titleHeading).toBeFocused();
    await captureBackground(page, "follow-paused", root);
    await advanceBackground(api, agentId, 14 * 1440);
    expect(await count()).toBe(1);
    await article.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(article.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await advanceBackground(api, agentId, 15 * 1440);
    await advanceBackground(api, agentId, 0);
    expect(await count()).toBe(2);
    const review = await rows.read(draft.id);
    expect(review.criteria[0]?.outcome).toBe("review");
    expect(
      (
        await api.post(`/api/v1/follow-ups/${draft.id}/decisions`, {
          data: { requestId: randomUUID(), action: "close", expectedVersion: review.version },
        })
      ).status(),
    ).toBe(409);
    await page.reload();
    await article.getByRole("button", { name: "Review evidence" }).click();
    const mark = article.getByRole("button", { name: "Mark as met" });
    await mark.scrollIntoViewIfNeeded();
    await captureBackground(page, "follow-evidence", root);
    await mark.focus();
    await mark.press("Enter");
    const close = article.getByRole("button", { name: "Confirm closure" });
    await close.click();
    await expect(article.getByText("Closed", { exact: true })).toBeVisible();
    await expect(titleHeading).toBeFocused();
    await page.reload();
    const closed = await rows.read(draft.id);
    expect(closed.status).toBe("closed");
    expect(closed.history).toEqual(review.history);
    expect(await chats()).toEqual(before);
    expect(await readTasks()).toBe(0);
    // The webhook was revoked, but its follow-up remains active. Over the
    // simulated weeks the two independent clocks must fail closed. Only
    // the original verified event can remain in the history.
    const unavailable = await rows.read(hook.id);
    expect(unavailable).toMatchObject({ source: null, sourceLabel: null, sourceLink: null });
    expect(unavailable.history).toEqual([
      expect.objectContaining({ cause: "calendar", outcome: "source_unavailable" }),
      expect.objectContaining({ cause: "reminder", outcome: "source_unavailable" }),
      ...revoked.history,
    ]);
  } finally {
    await context.close();
    await cell.stop();
    await api.dispose();
    await admin.dispose();
  }
});
