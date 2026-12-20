import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { TransferReview } from "../../packages/contracts/src/transfers";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { freshTeamBot, openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { compactNavigation, recordState } from "../support/delg-evidence";
import {
  authoredNote,
  checkTabletTarget,
  createReviewTeam,
  provideSharedNote,
  receivedNote,
  shareNote,
} from "../support/delg-sharing";
import { confirmDraft, openDraft, reviewDraft } from "../support/delg-transfer";
import type { MentionPayload } from "../support/fake-cell-plugin";
import { member, workspace } from "../support/files-activity";
import { askAgent, controlledCell } from "../support/files-turns";

test.use({ trace: "off", video: "off", screenshot: "off" });
test.setTimeout(180000);

test("only reviewed prose and independently permitted links reach an invitee or a separate bot thread", async ({
  browser,
}) => {
  const cell = await controlledCell();
  const owner = await workspace(browser, "transfer-owner");
  const { admin, api, page, bot, project } = owner;
  const key = randomUUID().slice(-7);
  const invitee = member(`transfer-peer-${key}`, `Jules ${key}`);
  const person = await ensureMember(admin, invitee, "standard");
  const colleague = await openAs(browser, invitee, project);
  const peer = await apiAs(invitee);
  const canary = "Keep the original schedule here.";
  const selection = "Our revised inventory is ready.";
  const prose = "Please check the revised totals for the team.";
  const handoff = "Compare the two approved totals.";
  try {
    await compactNavigation(page);
    await compactNavigation(colleague.page);
    const team = await freshTeamBot(admin, `Stock desk ${key}`);
    await cell.ackAll();
    // A third owner shares one real selection with both people and a
    // separate one with the sender alone. Neither grants a team bot access.
    const crew = await createReviewTeam(admin, key);
    await crew.add(owner.userId);
    await crew.add(person);
    const content = "The approved subtotal is forty.";
    const verified = await authoredNote(admin, content, `Approved totals ${key}.txt`);
    const access = await shareNote(admin, verified, crew.subject);
    const common = await receivedNote(api, verified.name);
    if (!common) throw new Error("Missing the sender’s team projection");
    expect((await receivedNote(peer, verified.name))?.ref).toEqual(common.ref);
    const restricted = await provideSharedNote(
      admin,
      api,
      owner.userId,
      "This note is for the sender alone.",
    );
    expect(await receivedNote(peer, restricted.file.name)).toBeNull();
    for (const sharedRef of [common.ref, restricted.sharedRef]) {
      const posted = await postAs(api, bot.dmId, "Check this selection.", { sharedRef });
      const event = await cell.waitFor(
        (e) =>
          e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message.id === posted.id,
        30000,
      );
      const turn = event.data as unknown as MentionPayload;
      await cell.reply(turn, "Received the request.");
      await cell.turnDone(turn, "replied");
    }
    let selectedId = "";
    for (const text of [canary, selection]) {
      const turn = await askAgent(cell, api, bot.dmId, text);
      if (text === selection) selectedId = turn.message.id;
      await cell.reply(turn, "Received.");
      await cell.turnDone(turn, "replied");
    }
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const source = `/api/v1/conversations/${bot.dmId}/messages`;
    expect((await peer.get(source)).status()).toBe(404);
    const draft = await openDraft(page, "invite", person);
    await draft.getByText("Choose visible excerpts", { exact: false }).click();
    await draft.getByRole("checkbox", { name: selection }).check();
    await expect(draft.getByRole("textbox", { name: "Message to share" })).toHaveValue(selection);
    await recordState(page, "transfer", "select", '[data-testid="transfer-dialog"]', () =>
      expect(draft.getByRole("textbox", { name: "Message to share" })).toHaveValue(selection),
    );
    for (const label of [verified.name, restricted.file.name]) {
      const choice = draft.getByRole("checkbox", { name: label, exact: true });
      await expect(choice).not.toBeChecked();
      await choice.check();
    }
    await reviewDraft(page, "invite", prose, { shown: verified.name, omitted: [restricted.file.name] });
    const review = draft.getByRole("region", { name: "Invitation details" });
    await expect(review).toHaveAttribute("tabindex", "0");
    await review.focus();
    await expect(review).toBeFocused();
    await expect(draft).not.toContainText(canary);
    const invitation = await confirmDraft(page, true);
    if (invitation.kind !== "invite") throw new Error("Expected invitation");
    await draft.getByRole("link", { name: "Open new chat" }).click();
    const path = `/chat/ai/${invitation.conversationId}`;
    await expect(page).toHaveURL(BASE_URL + path);
    await colleague.page.goto(BASE_URL + path);
    for (const p of [page, colleague.page]) {
      await expect(p.getByText(prose, { exact: true }).first()).toBeVisible();
      await expect(p.getByText(canary, { exact: true })).toHaveCount(0);
      await expect(p.getByText(selection, { exact: true })).toHaveCount(0);
      await expect(p.getByRole("link", { name: verified.name, exact: true })).toBeVisible();
      await expect(p.getByText(restricted.file.name, { exact: true })).toHaveCount(0);
    }
    const shared = colleague.page;
    await recordState(
      shared,
      "transfer",
      "shared",
      '[data-testid="ai-message"][data-role="user"]',
      async () => {
        await expect(shared.getByTestId("ai-message")).toHaveCount(1);
        await expect(shared.getByTestId("ai-message")).toContainText(prose);
        await expect(shared.getByRole("link", { name: verified.name, exact: true })).toBeVisible();
        await expect(shared.getByTestId("ai-message")).not.toContainText(content);
      },
    );
    expect((await peer.get(source)).status()).toBe(404);
    const chip = shared.getByRole("link", { name: verified.name, exact: true });
    await checkTabletTarget(shared, chip);
    await chip.click();
    await expect(shared.getByTestId("file-viewer")).toContainText(content);
    await shared.goto(BASE_URL + path);
    await expect(chip).toBeVisible();
    await crew.remove(person);
    await expect(chip).toHaveCount(0, { timeout: 15000 });
    await expect(shared.getByTestId("ai-message")).toContainText(prose);
    await expect(shared.getByTestId("ai-message")).not.toContainText(verified.name);
    expect(await receivedNote(peer, verified.name)).toBeNull();
    await expect(page.getByRole("link", { name: verified.name, exact: true })).toBeVisible();
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const dest = await openDraft(page, "handoff", team);
    await dest.getByRole("checkbox", { name: verified.name, exact: true }).check();
    await reviewDraft(page, "handoff", handoff, { omitted: [verified.name, restricted.file.name] });
    await expect(dest).not.toContainText(canary);
    const out = await confirmDraft(page, false);
    if (out.kind !== "handoff") throw new Error("Expected hand-off");
    const event = await cell.waitFor(
      (e) =>
        e.type === "agent.mention.v1" &&
        (e.data as unknown as MentionPayload).message.id === out.threadRootId,
      30000,
    );
    const task = event.data as unknown as MentionPayload;
    expect(task.agent.id).toBe(team);
    expect(task.message.text).toBe(handoff);
    expect(task.threadHistory).toHaveLength(0);
    expect(task.conversation.id).toBe(out.conversationId);
    for (const hidden of [
      canary,
      verified.name,
      common.ref.itemId,
      restricted.file.name,
      restricted.sharedRef.itemId,
      content,
    ])
      expect(JSON.stringify(task)).not.toContain(hidden);
    await cell.reply(task, "The two totals agree.");
    await cell.turnDone(task, "replied");
    await dest.getByRole("link", { name: "View team thread" }).click();
    await expect(page.getByText("The two totals agree.", { exact: true }).first()).toBeVisible();
    await recordState(page, "transfer", "destination", `[data-message-id="${out.threadRootId}"]`, () =>
      expect(page.getByText("The two totals agree.", { exact: true }).first()).toBeVisible(),
    );
    expect((await peer.get(`/api/v1/conversations/${out.conversationId}/messages`)).status()).toBe(404);
    const history = JSON.stringify(await (await api.get(source)).json());
    expect(history).toContain(canary);
    expect(history).not.toContain(handoff);
    expect(history).not.toContain(prose);
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const fresh = await openDraft(page, "invite", person);
    await fresh.getByText("Choose visible excerpts", { exact: false }).click();
    await fresh.getByRole("checkbox", { name: selection }).check();
    const pendingReview = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/transfers/preview",
    );
    await fresh.getByRole("button", { name: "Review invitation" }).click();
    const reviewed = await pendingReview;
    const { receipt: old } = TransferReview.parse(await reviewed.json());
    const withdrawn = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/transfers/cancel",
    );
    await expect(fresh.getByTestId("transfer-text")).toHaveText(selection);
    const edit = await api.patch(`/api/v1/messages/${selectedId}`, {
      data: { body: "Please recheck the figures today." },
    });
    expect(edit.ok(), "The owner updated the chosen excerpt").toBe(true);
    // The realtime edit removes the old action before the person could click.
    // Prove both the visible withdrawal and a refused replay of that exact draft.
    expect((await withdrawn).ok()).toBe(true);
    await expect(fresh.getByRole("button", { name: "Create chat and invite" })).toHaveCount(0);
    const replay = await api.post("/api/v1/transfers/confirm", {
      data: { ...reviewed.request().postDataJSON(), receiptId: old.receiptId, commitment: old.commitment },
    });
    expect([404, 409]).toContain(replay.status());
    await recordState(page, "transfer", "changed", '[data-testid="transfer-dialog"]', () =>
      expect(fresh.getByRole("button", { name: "Review again" })).toBeVisible(),
    );
    await fresh.getByRole("button", { name: "Review again" }).click();
    await expect(fresh.getByRole("textbox", { name: "Message to share" })).toHaveValue("");
    await page.keyboard.press("Escape");
    const draftBody = {
      source: { kind: "conversation", conversationId: bot.dmId },
      destination: { kind: "invite", userId: person },
      text: prose,
      excerpts: [],
      references: [],
    };
    const preview = await api.post("/api/v1/transfers/preview", { data: draftBody });
    const {
      receipt: { receiptId, commitment },
    } = TransferReview.parse(await preview.json());
    expect((await admin.post(`/api/v1/members/${person}/deactivate`)).ok()).toBe(true);
    const rejected = await api.post("/api/v1/transfers/confirm", {
      data: { ...draftBody, receiptId, commitment },
    });
    expect([404, 409]).toContain(rejected.status());
    await access.revoke();
    await restricted.revoke();
  } finally {
    await cell.stop();
    await peer.dispose();
    await colleague.context.close();
    await owner.close();
  }
});
