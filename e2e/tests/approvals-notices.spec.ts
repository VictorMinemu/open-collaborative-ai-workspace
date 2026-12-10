import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import {
  exchange,
  markUnread,
  newChat,
  removePersonalAgents,
  reviewScreen,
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
  askQuestion,
  captureHeld,
  clearNotices,
  clearOpenQuestions,
  fixedEntry,
  inboxItem,
  samWithFreshAgent,
  seedAutomationProposal,
  seedMemoryProposal,
  seedToolApproval,
  seedWorkZoneProposal,
  sendNotice,
} from "../support/approvals-notices";
import { cellToken, freshTeamBot } from "../support/bot-tools";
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

test.describe.configure({ mode: "serial" });

test("tracer: Sam approves a pending memory proposal from Approvals and the card in its chat shows it", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");

  const { sam, agent } = await samWithFreshAgent();
  await clearPendingApprovals(sam);
  await clearOpenQuestions(sam);
  const chatId = await newChat(sam, agent.id, "Keep track of the pump plants for me");
  const cell = await startCell();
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
    await expect(entry).toHaveAccessibleName("Approvals, 1 waiting for you", { timeout: 15_000 });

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
    await expect(fixedEntry(page, "approvals")).toHaveAccessibleName("Approvals");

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
    const { sam, agent } = await samWithFreshAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const chatId = await newChat(sam, agent.id, "Keep my supplier notes for me");
    const note = `Invoice for September, 3 plants (${w})`;
    const cell = await startCell();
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
    const { sam, agent } = await samWithFreshAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const memoryChat = await newChat(sam, agent.id, "Remember the pump plants");
    let device: FakeDeviceHandle | null = null;
    let ctx: BrowserContext | null = null;
    const cell = await startCell();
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
    const { sam, agent } = await samWithFreshAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const chatId = await newChat(sam, agent.id, "Keep my supplier notes for me");
    const cell = await startCell();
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
    const { sam, agent } = await samWithFreshAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    const waiting = await newChat(sam, agent.id, "Remember the pump plants");
    const other = await newChat(sam, agent.id, "Summarise the supplier calls");
    const cell = await startCell();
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
      await expect(row.getByTestId("needs-you-marker")).toHaveText("Needs you");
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

  test("the fixed entries: Approvals with 3 waiting, Notices with 5 new, Scheduled, and a chat that needs Sam", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const { sam, agent } = await samWithFreshAgent();
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);
    await clearNotices(sam);
    const asks = await newChat(sam, agent.id, "Plan the supplier visits");
    const notes = await newChat(sam, agent.id, "Tell me what changes this week");
    const cell = await startCell();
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
      for (const text of [
        "Acme confirmed Thursday's delivery.",
        "Globex sent a new price list.",
        "The Valencia audit moved to May 12.",
        "Initech's invoice is 5 days overdue.",
        "Your weekly report is ready.",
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
      await expect(fixedEntry(page, "approvals")).toHaveAccessibleName("Approvals, 3 waiting for you", {
        timeout: 15_000,
      });
      await expect(fixedEntry(page, "notices")).toHaveAccessibleName("Notices, 5 new", { timeout: 15_000 });
      await expect(fixedEntry(page, "scheduled")).toHaveAccessibleName("Scheduled");
      await expect(chatRow(page, asks)).toHaveAttribute("data-needs-you", "true");
      await expect(chatRow(page, notes)).not.toHaveAttribute("data-needs-you", "true");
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
    const { sam, samId, agent } = await samWithFreshAgent();
    const admin = await apiAs(ADMIN);
    await clearPendingApprovals(sam);
    await clearOpenQuestions(sam);

    // ---- HR: Sam joins the HR managers, so this month's pay run waits for him too (opened in the HR panel)
    if (!(await hrAccess(admin)).setUp) await hrSetup(admin);
    const added = await admin.put(`/api/v1/hr/managers/${samId}`);
    expect(added.ok(), `Sam an HR manager: ${added.status()} ${await added.text()}`).toBe(true);
    const months = await hrMonths(admin);
    if (!months.some((m) => m.status === "proposed")) {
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

    const chatId = await newChat(sam, agent.id, "Keep my supplier notes for me");
    const asks = await newChat(sam, agent.id, "Plan the supplier visits");
    let device: FakeDeviceHandle | null = null;
    let ctx: BrowserContext | null = null;
    const cell = await startCell();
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
    const { sam } = await samWithFreshAgent();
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
