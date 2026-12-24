import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import {
  answeredChat,
  exchange,
  markUnread,
  messagesOf,
  removePersonalAgents,
  reviewScreen,
  samApi,
  startCell,
  tagOf,
} from "../support/agent-section";
import {
  clearPendingApprovals,
  LUIS,
  listApprovalPolicies,
  seedApprovalMcp,
  setApprovalPolicy,
} from "../support/approvals";
import {
  ANA,
  askInThread,
  askQuestion,
  captureHeld,
  clearNotices,
  clearOpenQuestions,
  expireQuestion,
  fixedEntry,
  inboxItem,
  samWithFreshAgent,
  seedAutomationProposal,
  seedMemoryProposal,
  seedToolApproval,
  seedWorkZoneProposal,
  sendNotice,
} from "../support/approvals-notices";
import { addBot, waitBotReady } from "../support/automations";
import { cellToken, freshTeamBot } from "../support/bot-tools";
import { freshChannel } from "../support/chat";
import {
  addHrTerms,
  createHrPerson,
  hrAccess,
  hrGroup,
  hrMonths,
  hrPeriod,
  hrRoute,
  hrSetup,
  periodDays,
  putHrDays,
  waitMonthStatus,
} from "../support/hr";
import { test } from "../support/keys-test";
import { noticesOf } from "../support/notices";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * Approvals, notices and questions end to end (07.24, AGS2-01, AGS2-03, AGS2-06; D-01…D-04, D-10…D-12). On the real
 * stack with the fake cell: the agent's chat list starts with the Approvals entry and its waiting count, `/agent/approvals`
 * lists every pending decision and question that is the viewer's from any agent and any conversation, an item is decided
 * in place through the same route and one-use hash its in-chat card uses (so the card shows the decision too), a race
 * with the card ends in one success and one "Already decided", "Needs you" marks the chat row and the Agent nav, and a
 * question is answered by option or Other… (in its chat and from Approvals), raced from two pages, read by someone else
 * as "Waiting for Sam.", and expires. Every settled screen is reviewed with `reviewScreen` (axe, names, sideways scroll,
 * 44 px targets below 1024, light and dark) and the 3-second states with `captureHeld` (clock paused): the 16 `0724-*`
 * review names of UI-SPEC § Screenshots (Approvals and questions rows) at 390 and 1440.
 */

/**
 * 07.26 (D-01, D-44): a new personal agent starts its onboarding interview by itself. This spec is not about the
 * interview, so the owner skips it right after creating the agent (`POST /agents/:id/onboarding { action: "skip" }`):
 * the start job then finds no running interview and starts no turn of its own in the agent's first chat.
 */
async function skipInterview(api: APIRequestContext, agentId: string): Promise<void> {
  const res = await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } });
  expect(res.ok(), `skip the interview: ${res.status()}`).toBe(true);
  expect(((await res.json()) as { status: string | null }).status).toBe("skipped");
}

/** `samWithFreshAgent` with the new agent's interview skipped (above). */
async function samWithQuietAgent(): Promise<Awaited<ReturnType<typeof samWithFreshAgent>>> {
  const fresh = await samWithFreshAgent();
  await skipInterview(fresh.sam, fresh.agent.id);
  return fresh;
}

const DEVICE = "Studio Mac";
const PROJECT = "invoices-api";
/** A note of more than 500 characters: its card cannot show it as it is, so the request is only opened (review). */
const LONG_NOTE = Array.from(
  { length: 12 },
  (_, i) =>
    `Line ${i + 1}: delivery for plant ${String.fromCharCode(65 + (i % 3))}, 40 pallets, dock ${i + 2}.`,
).join(" ");

const width = (project: string) => tagOf(project);
const cardIn = (page: Page, kind: string) =>
  page.locator(`[data-testid="agent-card"][data-kind="${kind}"]`).last();

/** A chat row of the agent's list by chat id. */
const chatRow = (page: Page, chatId: string) =>
  page.locator(`[data-testid="agent-chat-row"][data-chat-id="${chatId}"]`);

/** Opens the Agent nav where it lives at this width: the rail at 1440, the drawer at 390. */
async function agentNav(page: Page): Promise<Locator> {
  if ((page.viewportSize()?.width ?? 1440) < 768) {
    await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.locator("[data-mobile-nav]")).toBeVisible();
  }
  return page.getByTestId("nav-agent").filter({ visible: true }).first();
}

/** Closes the drawer when one is open (390). */
async function closeDrawer(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1440) >= 768) return;
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-mobile-nav]")).toHaveCount(0);
}

/** Approves an item from Approvals through its confirmation (Approve, then the dialog's confirm). */
async function approveInPlace(page: Page, item: Locator): Promise<void> {
  await item.getByTestId("approval-item-approve").click();
  const confirm = page.getByTestId("approval-item-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm.getByTestId("approval-item-confirm-submit")).toBeEnabled({ timeout: 15_000 });
  await confirm.getByTestId("approval-item-confirm-submit").click();
  await expect(confirm).toBeHidden({ timeout: 15_000 });
}

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

/** A question's card wherever it shows (chat, thread or Approvals item), by question id. */
const questionCard = (page: Page, questionId: string) =>
  page.locator(`[data-testid="question-card"][data-question-id="${questionId}"]`).first();

/** The message row that holds a card: the touch root of a chat screen's checks. */
const messageRoot = (messageId: string) => `[data-message-id="${messageId}"]`;

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

const userMessages = (page: Page, text: string) =>
  page.locator('[data-testid="message"][data-author-kind="user"]').filter({ hasText: text });

const agentMessage = (page: Page, text: string) =>
  page.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: text });

/** The id of the message a card is posted in. */
async function cardMessageOf(card: Locator): Promise<string> {
  const id = await card.locator("xpath=ancestor::*[@data-message-id][1]").getAttribute("data-message-id");
  expect(id, "the card's message").toBeTruthy();
  return id as string;
}

test.describe.configure({ mode: "serial" });

test("tracer: Sam approves a pending memory proposal from Approvals and the card in its chat shows it", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");

  const { sam, agent } = await samWithQuietAgent();
  await clearPendingApprovals(sam);
  await clearOpenQuestions(sam);
  const cell = await startCell();
  const chatId = await answeredChat(cell, sam, agent.id, "Keep track of the pump plants for me");
  let approvalId: string;
  try {
    approvalId = await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId });
  } finally {
    await cell.stop();
  }

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The agent list starts with Approvals and the one request waiting for Sam
    await page.goto(`${BASE_URL}/agent`);
    const entry = fixedEntry(page, "approvals");
    await expect(entry).toHaveAccessibleName("Pending, 1 waiting for you", { timeout: 15_000 });

    // ---- The entry opens the viewer-wide page, and the request is there as an approval item
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/approvals`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "approvals");
    await expect(fixedEntry(page, "approvals")).toHaveAttribute("aria-current", "page");
    const item = inboxItem(page, approvalId);
    await expect(item).toBeVisible();
    await expect(item).toHaveAttribute("data-kind", "memory.write");
    await expect(item).toHaveAttribute("data-type", "approval");

    // ---- Approve in place: nothing is decided until Sam confirms
    await item.getByTestId("approval-item-approve").click();
    const confirm = page.getByTestId("approval-item-confirm");
    await expect(confirm).toBeVisible();
    await confirm.getByTestId("approval-item-confirm-submit").click();
    await expect(confirm).toBeHidden();

    // ---- The item leaves, the page is empty and the entry has no count any more
    await expect(item).toHaveCount(0);
    await expect(page.getByTestId("approvals-empty")).toBeVisible();
    await expect(fixedEntry(page, "approvals")).toHaveAccessibleName("Pending");

    // ---- The card in the chat the agent asked from shows the decision
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
    await expect(page.getByTestId("agent-card-decision")).toHaveText(/Approved/, { timeout: 15_000 });
  } finally {
    await context.close();
    await sam.dispose();
  }
});

// ================================================================ Approvals (D-01…D-04)

test.describe("Approvals", () => {
  test.beforeEach(() => {
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  });

  test("a tool call: Sam sees the exact values, approves from Approvals, and the card in its chat shows it", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const w = width(info.project.name);
    const { sam, agent } = await samWithQuietAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Keep my supplier notes for me");
    const note = `Invoice for September, 3 plants (${w})`;
    let approvalId: string;
    try {
      approvalId = await seedToolApproval(admin, sam, { agentId: agent.id, chatId, note });
    } finally {
      await cell.stop();
    }

    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await page.clock.install();
      await page.goto(`${BASE_URL}/agent/approvals`);
      const item = inboxItem(page, approvalId);
      await expect(item).toBeVisible({ timeout: 15_000 });
      await expect(item).toHaveAttribute("data-kind", "tool.call");

      // ---- The confirmation shows the exact values the agent will send, and Approve waits for them
      await item.getByTestId("approval-item-approve").click();
      const confirm = page.getByTestId("approval-item-confirm");
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText("Approve this action?");
      await expect(confirm.getByTestId("approval-item-values")).toContainText(note, { timeout: 15_000 });
      await expect(confirm.getByTestId("approval-item-confirm-submit")).toBeEnabled();
      await captureHeld(page, "0724-approvals-confirm", { touch: '[data-testid="approval-item-confirm"]' });

      // ---- Approve: the item leaves, and the card in the chat it came from reads Approved
      await confirm.getByTestId("approval-item-confirm-submit").click();
      await expect(confirm).toBeHidden({ timeout: 15_000 });
      await expect(item).toHaveCount(0, { timeout: 15_000 });
      await page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
      await expect(cardIn(page, "approval").getByTestId("agent-card-decision")).toContainText(
        "Approved by Sam Lee",
        { timeout: 15_000 },
      );
    } finally {
      await closeAll(context);
      await admin.dispose();
      await sam.dispose();
    }
  });

  test("a memory proposal is approved in place; a Work Zone proposal on an offline device shows why Start waits and is dismissed", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const memoryChat = await answeredChat(cell, sam, agent.id, "Remember the pump plants");
    let device: FakeDeviceHandle | null = null;
    let ctx: BrowserContext | null = null;
    try {
      const memoryId = await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId: memoryChat });
      device = await startFakeDevice(sam, { name: DEVICE, projectName: PROJECT });
      const { context, page } = await openAs(browser, SAM, info.project.name);
      ctx = context;
      const proposalId = await seedWorkZoneProposal(page, {
        cell,
        agentId: agent.id,
        dmId: agent.dmId,
        projectId: device.projectId,
        deviceId: device.deviceId,
      });
      await device.shutdown();

      await page.goto(`${BASE_URL}/agent/approvals`);
      // ---- Memory: Approve and apply, the item leaves
      const memory = inboxItem(page, memoryId);
      await expect(memory).toHaveAttribute("data-kind", "memory.write", { timeout: 15_000 });
      await approveInPlace(page, memory);
      await expect(memory).toHaveCount(0, { timeout: 15_000 });

      // ---- Work Zone: Start session is aria-disabled with its visible reason while the device is offline
      const wz = inboxItem(page, proposalId);
      await expect(wz).toHaveAttribute("data-kind", "work_zone.start");
      const start = wz.getByTestId("approval-item-approve");
      const reason = wz.getByTestId("approval-item-blocked");
      await expect(reason).toHaveText(`${DEVICE} is offline. You can start it when the device is back.`, {
        timeout: 30_000,
      });
      await expect(start).toHaveText(/Start session/);
      await expect(start).toHaveAttribute("aria-disabled", "true");
      await expect(start).toHaveAttribute("aria-describedby", (await reason.getAttribute("id")) ?? "missing");
      // aria-disabled keeps it focusable; Playwright treats it as disabled, so the click is forced: nothing opens.
      await start.click({ force: true });
      await expect(page.getByTestId("approval-item-confirm")).toHaveCount(0);

      // ---- Dismiss: the proposal leaves
      await wz.getByTestId("approval-item-deny").click();
      const confirm = page.getByTestId("approval-item-confirm");
      await expect(confirm).toBeVisible();
      await confirm.getByTestId("approval-item-confirm-submit").click();
      await expect(confirm).toBeHidden({ timeout: 15_000 });
      await expect(wz).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByTestId("approvals-empty")).toBeVisible();
    } finally {
      await cell.stop();
      await closeAll(ctx);
      await device?.stop();
      await sam.dispose();
    }
  });

  test("a race with the in-chat card: the card wins, Approvals says Already decided for 3 s and the item leaves", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Keep my supplier notes for me");
    let approvalId: string;
    try {
      approvalId = await seedToolApproval(admin, sam, { agentId: agent.id, chatId });
    } finally {
      await cell.stop();
    }

    const a = await openAs(browser, SAM, info.project.name);
    const b = await openAs(browser, SAM, info.project.name);
    try {
      // ---- Page B (Approvals): Sam opens the confirmation; the item holds while it is open
      await b.page.clock.install();
      await b.page.goto(`${BASE_URL}/agent/approvals`);
      const item = inboxItem(b.page, approvalId);
      await expect(item).toBeVisible({ timeout: 15_000 });
      await item.getByTestId("approval-item-approve").click();
      const confirm = b.page.getByTestId("approval-item-confirm");
      await expect(confirm.getByTestId("approval-item-confirm-submit")).toBeEnabled({ timeout: 15_000 });

      // ---- Page A (the chat): Sam approves in the card first
      await a.page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
      const card = cardIn(a.page, "approval");
      await card.getByTestId("agent-card-approve").click();
      await a.page.getByTestId("agent-card-confirm").getByTestId("agent-card-confirm-submit").click();
      await expect(card.getByTestId("agent-card-decision")).toContainText("Approved by Sam Lee", {
        timeout: 15_000,
      });

      // ---- Page B confirms: one success already happened, so this one reads Already decided, then the item leaves
      await confirm.getByTestId("approval-item-confirm-submit").click();
      const already = item.getByTestId("approval-item-already");
      await expect(already).toHaveText("Already decided", { timeout: 15_000 });
      await captureHeld(b.page, "0724-approvals-already");
      await expect(item).toHaveCount(0, { timeout: 15_000 });
      const decided = await sam.get(`/api/v1/approvals/${approvalId}`);
      expect(decided.ok()).toBe(true);
      expect(((await decided.json()) as { status: string }).status).toBe("approved");
    } finally {
      await closeAll(a.context, b.context);
      await admin.dispose();
      await sam.dispose();
    }
  });

  test("Needs you: the chat row and the Agent nav say a request waits, and both clear after Sam decides", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const waiting = await answeredChat(cell, sam, agent.id, "Remember the pump plants");
    const other = await answeredChat(cell, sam, agent.id, "Summarise the supplier calls");
    let approvalId: string;
    try {
      approvalId = await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId: waiting });
      // The Agent entry also carries its unread count: one chat Sam has not read.
      await exchange(sam, other, "Anything new from Acme?");
    } finally {
      await cell.stop();
    }
    await markUnread(sam, other);

    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      const mobile = info.project.name === "mobile";
      await page.goto(`${BASE_URL}/agent/${agent.id}${mobile ? "" : `/c/${waiting}`}`);
      const row = chatRow(page, waiting);
      await expect(row).toHaveAttribute("data-needs-you", "true", { timeout: 15_000 });
      await expect(row.getByTestId("needs-you-marker")).toHaveText("Review memory");
      await expect(chatRow(page, other)).not.toHaveAttribute("data-needs-you", "true");

      const nav = await agentNav(page);
      await expect(nav.getByTestId("nav-agent-needs-you")).toBeVisible();
      await expect(nav).toHaveAccessibleName(/1 waiting for you/);
      await reviewScreen(page, "0724-nav-needs-you", mobile ? { touch: "[data-mobile-nav]" } : {});
      await closeDrawer(page);

      // ---- Sam decides from Approvals; the marker and the dot clear
      await fixedEntry(page, "approvals").click();
      await expect(page).toHaveURL(`${BASE_URL}/agent/approvals`);
      const item = inboxItem(page, approvalId);
      await approveInPlace(page, item);
      await expect(item).toHaveCount(0, { timeout: 15_000 });
      if (mobile) await page.getByTestId("agent-page-back").click();
      else await page.getByTestId("agent-all-chats").click();
      await expect(chatRow(page, waiting)).toBeVisible({ timeout: 15_000 });
      await expect(chatRow(page, waiting)).not.toHaveAttribute("data-needs-you", "true", { timeout: 15_000 });
      await expect(chatRow(page, waiting).getByTestId("needs-you-marker")).toHaveCount(0);
      const after = await agentNav(page);
      await expect(after.getByTestId("nav-agent-needs-you")).toHaveCount(0, { timeout: 15_000 });
      await closeDrawer(page);
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("the list prioritizes Approvals and Docs, hides Notices even with five new items and flags a chat that needs Sam", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    await clearNotices(sam);
    const cell = await startCell();
    const asks = await answeredChat(cell, sam, agent.id, "Plan the supplier visits");
    const notes = await answeredChat(cell, sam, agent.id, "Tell me what changes this week");
    try {
      await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId: asks });
      await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId: asks });
      await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId: asks,
        question: "Which plant should I visit first?",
        options: ["Valencia", "Murcia"],
      });
      // The two proposals also create an alert each. The question stays in Approvals alone.
      expect((await noticesOf(sam)).filter((n) => n.kind === "approval.waiting")).toHaveLength(2);
      for (const text of [
        "Acme confirmed Thursday's delivery.",
        "Globex sent a new price list.",
        "The Valencia audit moved to May 12.",
      ]) {
        expect(await sendNotice(sam, { cell, agentId: agent.id, chatId: notes, text })).not.toBeNull();
      }
    } finally {
      await cell.stop();
    }

    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      const mobile = info.project.name === "mobile";
      // 1440: the Approvals page beside the list (Approvals active); 390: the list itself.
      await page.goto(`${BASE_URL}/agent${mobile ? `/${agent.id}` : "/approvals"}`);
      await expect(fixedEntry(page, "approvals")).toHaveAccessibleName("Pending, 3 waiting for you", {
        timeout: 15_000,
      });
      await expect(fixedEntry(page, "notices")).toHaveCount(0);
      await expect(page.getByTestId("agent-entry-files")).toHaveAccessibleName("Docs");
      await expect(fixedEntry(page, "scheduled")).toBeHidden();
      await expect(chatRow(page, asks)).toHaveAttribute("data-needs-you", "true");
      if (mobile) await expect(chatRow(page, notes)).not.toHaveAttribute("data-needs-you", "true");
      else await expect(chatRow(page, notes)).toHaveCount(0);
      if (!mobile) {
        await expect(fixedEntry(page, "approvals")).toHaveAttribute("aria-current", "page");
        await expect(page.getByTestId("approval-item")).toHaveCount(3);
      }
      await reviewScreen(page, "0724-fixed-entries");
    } finally {
      await closeAll(context);
      await clearNotices(sam);
      await sam.dispose();
    }
  });

  test("the list: every kind that waits for Sam, each decided the way its card decides or opened", async ({
    browser,
  }, info) => {
    test.setTimeout(420_000);
    const { sam, samId, agent } = await samWithQuietAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);

    // ---- HR: Sam joins the HR managers, so this month's pay run waits for him too (opened in the HR panel)
    if (!(await hrAccess(admin)).setUp) await hrSetup(admin);
    const added = await admin.put(`/api/v1/hr/managers/${samId}`);
    expect(added.ok(), `Sam an HR manager: ${added.status()} ${await added.text()}`).toBe(true);
    const months = await hrMonths(admin);
    // A proposed month counts only while its confirm still waits: another spec's cleanup (approvals-journey denies the
    // admin's pending requests) can deny it, and the month then stays proposed with nothing left to decide.
    const confirms = await admin.get("/api/v1/approvals?role=decider&status=pending&kinds=hr.month_confirm");
    expect(confirms.ok(), `pending month confirms: ${confirms.status()}`).toBe(true);
    const waiting = ((await confirms.json()) as { items: unknown[] }).items.length > 0;
    if (!waiting || !months.some((m) => m.status === "proposed")) {
      const period = hrPeriod(
        info.project.name,
        months.map((m) => m.period),
      );
      const { first, last } = periodDays(period);
      const spain = await hrGroup(admin, "Spain");
      const route = await hrRoute(admin, "Spain direct");
      const payer = await admin.patch(`/api/v1/hr/pay-routes/${route.id}`, {
        data: { payerUserId: await userIdOf(admin) },
      });
      expect(payer.ok(), `Spain direct payer: ${payer.status()} ${await payer.text()}`).toBe(true);
      const person = await createHrPerson(admin, {
        displayName: `Elena Prado ${width(info.project.name)}`,
        groupId: spain.id,
        first,
        last,
      });
      await addHrTerms(admin, person.id, {
        effectiveFrom: first,
        basis: "daily",
        amountMinor: 7_000,
        currency: "EUR",
      });
      await putHrDays(admin, person.id, period, "20");
      const build = await admin.post("/api/v1/hr/months/build", { data: { period } });
      expect(build.status(), `build ${period}: ${await build.text()}`).toBe(202);
      await waitMonthStatus(admin, period, "proposed", 90_000);
    }

    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Keep my supplier notes for me");
    const asks = await answeredChat(cell, sam, agent.id, "Plan the supplier visits");
    let device: FakeDeviceHandle | null = null;
    let ctx: BrowserContext | null = null;
    try {
      const exact = await seedToolApproval(admin, sam, { agentId: agent.id, chatId });
      const review = await seedToolApproval(admin, sam, { agentId: agent.id, chatId, note: LONG_NOTE });
      const memory = await seedMemoryProposal(sam, { cell, agentId: agent.id, chatId });
      const automation = await seedAutomationProposal(sam, { cell, agentId: agent.id, chatId });
      const { questionId } = await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId: asks,
        question: "Which supplier should I contact first?",
        options: ["Acme", "Globex", "Initech"],
        allowOther: true,
      });
      device = await startFakeDevice(sam, { name: DEVICE, projectName: PROJECT });
      const { context, page } = await openAs(browser, SAM, info.project.name);
      ctx = context;
      const wz = await seedWorkZoneProposal(page, {
        cell,
        agentId: agent.id,
        dmId: agent.dmId,
        projectId: device.projectId,
        deviceId: device.deviceId,
      });
      await device.shutdown();

      await page.goto(`${BASE_URL}/agent/approvals`);
      const list = page.getByTestId("approvals-list");
      await expect(list).toBeVisible({ timeout: 15_000 });
      await expect(inboxItem(page, exact).getByTestId("approval-item-approve")).toHaveText(/Approve/);
      await expect(inboxItem(page, review).getByTestId("approval-item-open")).toBeVisible();
      await expect(inboxItem(page, review).getByTestId("approval-item-approve")).toHaveCount(0);
      await expect(inboxItem(page, memory).getByTestId("approval-item-review")).toHaveText(/Review changes/);
      await expect(inboxItem(page, automation)).toHaveAttribute("data-kind", "automation.create");
      await expect(inboxItem(page, automation).getByTestId("approval-item-approve")).toHaveText(
        /Create automation/,
      );
      await expect(inboxItem(page, wz).getByTestId("approval-item-blocked")).toContainText("is offline", {
        timeout: 30_000,
      });
      await expect(inboxItem(page, questionId)).toHaveAttribute("data-type", "question");
      await expect(inboxItem(page, questionId).getByTestId("question-option")).toHaveCount(3);
      const hr = list.locator('[data-testid="approval-item"][data-kind="hr.month_confirm"]');
      await expect(hr).toHaveCount(1);
      await expect(hr.getByTestId("approval-item-open")).toBeVisible();
      await expect(page.getByTestId("approval-item")).toHaveCount(7);
      // Reading requests never approves, dismisses or hides them. Changes survive a reload for this viewer.
      const oldest = page.getByTestId("approvals-oldest");
      await oldest.click();
      await expect(oldest).toHaveAttribute("aria-pressed", "true");
      await oldest.click();
      const read = page.getByTestId("approvals-read");
      await read.click();
      await expect(list.locator('[data-read="true"]')).toHaveCount(7);
      await expect(inboxItem(page, exact).getByTestId("approval-item-approve")).toBeVisible();
      await expect(page.getByTestId("approval-item-confirm")).toHaveCount(0);
      await inboxItem(page, exact).getByRole("button", { name: "Mark as unread" }).click();
      await page.reload();
      await expect(inboxItem(page, exact)).toHaveAttribute("data-read", "false");
      await expect(list.locator('[data-read="true"]')).toHaveCount(6);
      await expect(page.getByTestId("approval-item")).toHaveCount(7);
      await reviewScreen(page, "0724-approvals");
    } finally {
      await cell.stop();
      await closeAll(ctx);
      await device?.stop();
      const removed = await admin.delete(`/api/v1/hr/managers/${samId}`);
      expect(removed.ok(), `Sam no longer an HR manager: ${removed.status()}`).toBe(true);
      await clearPendingApprovals(sam);
      await clearOpenQuestions(sam);
      await admin.dispose();
      await sam.dispose();
    }
  });

  test("the page states: nothing waits, loading, and a failed load with Try again", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const { sam } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      // ---- Empty
      await page.goto(`${BASE_URL}/agent/approvals`);
      await expect(page.getByTestId("approvals-empty")).toContainText("Nothing waits for you", {
        timeout: 15_000,
      });
      await reviewScreen(page, "0724-approvals-empty");

      // ---- Loading: the inbox request is held until the screen is taken
      const held: Array<() => Promise<void>> = [];
      await page.route("**/api/v1/approvals-inbox**", (route) => {
        held.push(() => route.continue());
      });
      await page.goto(`${BASE_URL}/agent/approvals`);
      await expect(page.getByTestId("approvals-loading")).toBeVisible({ timeout: 15_000 });
      await reviewScreen(page, "0724-approvals-loading");
      await page.unroute("**/api/v1/approvals-inbox**");
      for (const release of held.splice(0)) await release().catch(() => undefined);

      // ---- Error: the inbox fails; Try again is offered
      await page.route("**/api/v1/approvals-inbox**", (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: '{"error":{"code":"internal"}}',
        }),
      );
      await page.goto(`${BASE_URL}/agent/approvals`);
      const error = page.getByTestId("approvals-error");
      await expect(error).toContainText("Couldn't load your approvals.", { timeout: 30_000 });
      await expect(error.getByRole("button", { name: "Try again" })).toBeVisible();
      await reviewScreen(page, "0724-approvals-error");
      await page.unroute("**/api/v1/approvals-inbox**");
      await error.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByTestId("approvals-empty")).toBeVisible({ timeout: 15_000 });
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("a member without a personal agent: Approvals full width with a team bot's action, no list and no back", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const admin = await apiAs(ADMIN);
    const luisId = await ensureMember(admin, LUIS, "standard");
    const luis = await apiAs(LUIS);
    await removePersonalAgents(luis, luisId);
    await clearPendingApprovals(luis);
    const { serverId, safeName } = await seedApprovalMcp(admin);
    const tool = `${safeName}__write_note`;
    if (
      !(await listApprovalPolicies(admin, "org")).some(
        (p) => p.toolPattern === tool && p.mode === "always" && p.approverKind === "requester",
      )
    ) {
      await setApprovalPolicy(admin, {
        scopeUnitId: null,
        toolPattern: tool,
        mode: "always",
        approverKind: "requester",
      });
    }
    const botId = await freshTeamBot(admin, "Ledger");
    const granted = await admin.patch(`/api/v1/agents/${botId}/capabilities`, {
      data: { tools: [{ sourceKind: "mcp", sourceId: serverId, tool }] },
    });
    expect(granted.ok(), `grant ${tool}: ${granted.status()} ${await granted.text()}`).toBe(true);
    const dm = await luis.post(`/api/v1/agents/${botId}/dm`);
    expect(dm.ok(), `Luis's DM with Ledger: ${dm.status()} ${await dm.text()}`).toBe(true);
    const dmId = ((await dm.json()) as { dmId: string }).dmId;
    const cell = await startCell();
    try {
      await exchange(
        luis,
        dmId,
        `Save it [[call write_note ${JSON.stringify({ text: "Pallet count for dock 4" })}]]`,
      );
    } finally {
      await cell.stop();
    }
    let approvalId = "";
    await expect
      .poll(
        async () => {
          const res = await luis.get("/api/v1/approvals?role=decider&status=pending&kinds=tool.call");
          approvalId = ((await res.json()) as { items: Array<{ id: string }> }).items[0]?.id ?? "";
          return approvalId;
        },
        { timeout: 20_000, message: "Luis's pending tool call" },
      )
      .not.toBe("");

    const { context, page } = await openAs(browser, LUIS, info.project.name);
    try {
      await page.goto(`${BASE_URL}/agent/approvals`);
      const item = inboxItem(page, approvalId);
      await expect(item).toBeVisible({ timeout: 15_000 });
      await expect(item).toContainText("Ledger");
      await expect(item.getByTestId("approval-item-approve")).toBeVisible();
      await expect(page.getByTestId("agent-page-back")).toHaveCount(0);
      await expect(page.getByTestId("agent-fixed-entries")).toHaveCount(0);
      await reviewScreen(page, "0724-approvals-no-agent", { touch: '[data-testid="agent-page"]' });
    } finally {
      await closeAll(context);
      await clearPendingApprovals(luis);
      await luis.dispose();
      await admin.dispose();
    }
  });
});

// ================================================================ Questions (D-10…D-12)

test.describe("Questions", () => {
  test.beforeEach(() => {
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  });

  test("Sam answers by option and by Other… in his agent chat; each answer is his message and the agent replies", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Plan the supplier calls");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      const first = await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId,
        question: "Which supplier should I contact first?",
        options: ["Acme", "Globex", "Initech", "Umbrella"],
        allowOther: true,
      });
      await page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
      const card = questionCard(page, first.questionId);
      await expect(card).toHaveAttribute("data-state", "pending", { timeout: 15_000 });
      await expect(card).toHaveAttribute("data-asked", "me");
      await expect(card.getByTestId("question-option")).toHaveCount(4);
      await expect(card.getByTestId("question-other")).toBeVisible();
      await expect(card).toContainText("Only you can answer. Expires in 7 days.");
      await card.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-question");

      // ---- One tap answers: the card reads "You answered «Globex»", the answer is Sam's message, the agent replies
      await card.locator('[data-testid="question-option"][data-index="1"]').click();
      await expect(card.getByTestId("question-answered")).toContainText("You answered «Globex»", {
        timeout: 15_000,
      });
      await expect(card).toHaveAttribute("data-state", "answered");
      await expect(card.locator('[data-chosen="true"]')).toHaveText(/Globex/);
      await expect(userMessages(page, "Globex").last()).toBeVisible({ timeout: 15_000 });
      await expect(agentMessage(page, "On it: Globex").last()).toBeVisible({ timeout: 20_000 });
      await page.mouse.move(0, 0); // no hover toolbar over the card in the screen
      await reviewScreen(page, "0724-question-answered");

      // ---- Other…: Sam types his own answer and sends it with Send answer
      const second = await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId,
        question: "Who should I copy on the order?",
        options: ["Purchasing", "Finance"],
        allowOther: true,
      });
      const other = questionCard(page, second.questionId);
      await expect(other).toHaveAttribute("data-state", "pending", { timeout: 15_000 });
      await other.getByTestId("question-other").click();
      const input = other.getByTestId("question-other-input");
      await expect(input).toBeFocused();
      await input.fill("Copy Marta in logistics, she tracks the pallets");
      await other.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-question-other");
      await other.getByTestId("question-other-send").click();
      await expect(other.getByTestId("question-answered")).toContainText("You answered:", {
        timeout: 15_000,
      });
      await expect(other.getByTestId("question-answer-text")).toHaveText(
        "Copy Marta in logistics, she tracks the pallets",
      );
      await expect(userMessages(page, "Copy Marta in logistics").last()).toBeVisible({ timeout: 15_000 });
    } finally {
      await cell.stop();
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("a team bot asks Sam in a channel thread: Ana reads the options as text and 'Waiting for Sam Lee.'", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const admin = await apiAs(ADMIN);
    const { sam } = await samApi();
    await ensureMember(admin, ANA, "standard");
    const ana = await apiAs(ANA);
    const botId = await freshTeamBot(admin, "Scout");
    const channel = await freshChannel(admin, [sam, ana], "suppliers");
    await addBot(admin, channel.id, botId);
    const cell = await startCell();
    await waitBotReady(admin, botId);
    const asked = await askInThread(sam, {
      cell,
      agentId: botId,
      botName: "Scout",
      channelId: channel.id,
      question: "Which warehouse should receive the Acme order?",
      options: ["Valencia", "Murcia", "Alicante"],
      allowOther: true,
    }).finally(() => cell.stop());

    const { context, page } = await openAs(browser, ANA, info.project.name);
    try {
      await page.goto(`${BASE_URL}/chat/${channel.id}?thread=${asked.rootId}`);
      const card = questionCard(page, asked.questionId);
      await expect(card).toHaveAttribute("data-asked", "other", { timeout: 20_000 });
      await expect(card.getByTestId("question-waiting")).toHaveText(/^Waiting for Sam( Lee)?\.$/);
      // The options are read as text (list items), never as buttons; no Other… either.
      await expect(card.locator('li[data-testid="question-option"]')).toHaveCount(3);
      await expect(card.getByTestId("question-other")).toHaveCount(0);
      await expect(card.getByRole("button")).toHaveCount(0);
      await card.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-question-waiting", { touch: messageRoot(asked.cardMessageId) });
    } finally {
      await closeAll(context);
      // Nothing of this question is left waiting for Sam in later tests.
      await expireQuestion(sam, asked.questionId);
      await ana.dispose();
      await sam.dispose();
      await admin.dispose();
    }
  });

  test("two pages of Sam answer at once: one answer posts, the other page says Already answered, both end alike", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Plan the supplier calls");
    const a = await openAs(browser, SAM, info.project.name);
    const b = await openAs(browser, SAM, info.project.name);
    try {
      const { questionId } = await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId,
        question: "Which day suits the Acme call?",
        options: ["Monday", "Tuesday", "Wednesday"],
      });
      const cards: Locator[] = [];
      for (const p of [a.page, b.page]) {
        await p.clock.install();
        await p.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
        const card = questionCard(p, questionId);
        await expect(card.getByTestId("question-option")).toHaveCount(3, { timeout: 15_000 });
        await card.scrollIntoViewIfNeeded();
        cards.push(card);
      }
      const [ca, cb] = cards as [Locator, Locator];
      await Promise.all([
        ca.locator('[data-testid="question-option"][data-index="0"]').click(),
        cb.locator('[data-testid="question-option"][data-index="1"]').click(),
      ]);

      // ---- The page that lost reads "Already answered" with its toast for 3 s (held for the review)
      let loser = -1;
      await expect
        .poll(
          async () => {
            for (const [i, c] of [ca, cb].entries()) {
              if ((await c.getByTestId("question-already").count()) > 0) loser = i;
            }
            return loser;
          },
          { timeout: 10_000, intervals: [50, 100, 100, 200], message: "one page reads Already answered" },
        )
        .not.toBe(-1);
      const lost = [a.page, b.page][loser] as Page;
      const lostCard = [ca, cb][loser] as Locator;
      await expect(lostCard.getByTestId("question-already")).toHaveText("Already answered");
      await expect(toastWith(lost, "Already answered")).toBeVisible();
      await lost.mouse.move(0, 0); // no hover toolbar over the card in the screen
      await captureHeld(lost, "0724-question-already", { touch: messageRoot(await cardMessageOf(lostCard)) });

      // ---- Both cards end on the same answer, and exactly one answer message exists
      await expect(ca.getByTestId("question-answered")).toBeVisible({ timeout: 15_000 });
      await expect(cb.getByTestId("question-answered")).toBeVisible({ timeout: 15_000 });
      const said = await ca.getByTestId("question-answered").innerText();
      expect(said).toMatch(/^You answered «(Monday|Tuesday)»/);
      await expect(cb.getByTestId("question-answered")).toHaveText(said);
      const answers = (await messagesOf(sam, chatId)).filter(
        (m) => m.authorKind === "user" && /^(Monday|Tuesday)$/.test(m.body.trim()),
      );
      expect(answers, "exactly one answer message").toHaveLength(1);
    } finally {
      await cell.stop();
      await closeAll(a.context, b.context);
      await sam.dispose();
    }
  });

  test("a question expires: the card reads 'No answer — expired' and the item leaves Approvals", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Plan the supplier calls");
    const asked = await askQuestion(sam, {
      cell,
      agentId: agent.id,
      chatId,
      question: "Should I reorder the Q3 pallets?",
      options: ["Yes", "Not yet"],
    }).finally(() => cell.stop());
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await page.goto(`${BASE_URL}/agent/approvals`);
      await expect(inboxItem(page, asked.questionId)).toBeVisible({ timeout: 15_000 });
      await page.goto(`${BASE_URL}/agent/${agent.id}/c/${chatId}`);
      const card = questionCard(page, asked.questionId);
      await expect(card).toHaveAttribute("data-state", "pending", { timeout: 15_000 });

      await expireQuestion(sam, asked.questionId);
      await expect(card.getByTestId("question-expired")).toHaveText("No answer — expired", {
        timeout: 15_000,
      });
      await expect(card).toHaveAttribute("data-state", "expired");
      await expect(card.locator('button[data-testid="question-option"]')).toHaveCount(0);
      await card.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0724-question-expired");

      await page.goto(`${BASE_URL}/agent/approvals`);
      await expect(page.getByTestId("approvals-empty")).toBeVisible({ timeout: 15_000 });
      await expect(inboxItem(page, asked.questionId)).toHaveCount(0);
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("Sam answers a question from Approvals with Other…; the item leaves with 'Answer sent.'", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { sam, agent } = await samWithQuietAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, agent.id, "Plan the supplier calls");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      const { questionId } = await askQuestion(sam, {
        cell,
        agentId: agent.id,
        chatId,
        question: "Which carrier should ship the Globex order?",
        options: ["DHL", "SEUR", "Correos"],
        allowOther: true,
      });
      await page.goto(`${BASE_URL}/agent/approvals`);
      const item = inboxItem(page, questionId);
      await expect(item).toHaveAttribute("data-type", "question", { timeout: 15_000 });
      await expect(item.getByTestId("question-option")).toHaveCount(3);
      await item.getByTestId("question-other").click();
      const input = item.getByTestId("question-other-input");
      await expect(input).toBeFocused();
      await input.fill("Ask Globex to collect it themselves");
      await reviewScreen(page, "0724-question-inbox-other");
      await item.getByTestId("question-other-send").click();
      await expect(toastWith(page, "Answer sent.")).toBeVisible({ timeout: 15_000 });
      await expect(item).toHaveCount(0, { timeout: 15_000 });
      await expect
        .poll(
          async () => (await messagesOf(sam, chatId)).some((m) => m.body.includes("collect it themselves")),
          {
            timeout: 15_000,
            message: "the answer is Sam's message in the chat",
          },
        )
        .toBe(true);
    } finally {
      await cell.stop();
      await closeAll(context);
      await sam.dispose();
    }
  });
});
