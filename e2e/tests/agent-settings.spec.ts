import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, openAs } from "../support/actors";
import { messagesOf, reviewScreen } from "../support/agent-section";
import { inboxItem } from "../support/approvals-notices";
import { cellToken, freshPersonalBot } from "../support/bot-tools";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL } from "./env";

/**
 * ADR-0161: a person sets OCW up by asking their own agent. The simulated cell calls `ocw_settings` for real, the card
 * shows every value before and after, and only the person's approval changes anything: on the card in the chat, in the
 * approval's own review, or in the words they already wrote (ADR-0150), except for who is paid and how. Human resources goes from nothing to configured without opening its settings.
 */

type Policy = { typeKey: string; groupId: string | null; daysPerYearHalves: number | null };

async function json<T>(api: APIRequestContext, path: string): Promise<T> {
  const res = await api.get(`/api/v1${path}`);
  expect(res.ok(), `GET ${path}: ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("a person sets Human resources up by asking their agent, one approval at a time", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const days = mobile ? 24 : 23;
  const zone = mobile ? "America/Bogota" : "Europe/Lisbon";

  const admin = await apiAs(ADMIN);
  const { user } = await json<{ user: { id: string } }>(admin, "/me");
  const bot = await freshPersonalBot(ADMIN, user.id);
  const skipped = await admin.post(`/api/v1/agents/${bot.id}/onboarding`, { data: { action: "skip" } });
  expect(skipped.ok(), `skip the interview: ${skipped.status()}`).toBe(true);
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token, autoAck: true, autoReply: true });
  await cell.start();
  const { context, page } = await openAs(browser, ADMIN, info.project.name);
  page.setDefaultTimeout(20_000);
  try {
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${bot.dmId}`);
    /** What `act` sets off is over: a message sent in the same instant as the turn closes waits for the queue's sweep. */
    const untilIdle = async (act: () => Promise<void>) => {
      const closed = cell.doneReports.length;
      await act();
      await expect.poll(() => cell.doneReports.length, { timeout: 30_000 }).toBeGreaterThan(closed);
    };
    /** The person writes; their agent answers with one real call. */
    const ask = async (text: string, args: Record<string, unknown>) => {
      const start = cell.workspaceRequests.length;
      const box = page.getByTestId("composer");
      await box.fill(`${text} [[call ocw_settings ${JSON.stringify(args)}]]`);
      await untilIdle(() => box.press("Enter"));
      expect(cell.workspaceRequests.length).toBeGreaterThan(start);
      const reply = cell.workspaceRequests[start];
      expect(reply?.body, JSON.stringify(reply?.body)).toMatchObject({ ok: true });
      return reply?.body as {
        approvalId?: string;
        status?: string;
        settings?: { missing: string[]; canChange: boolean };
      };
    };
    const card = (text: string) =>
      page.locator('[data-testid="agent-card"][data-approval-status="pending"]').filter({ hasText: text });
    const approveOnCard = async (text: string, name: string) => {
      const pending = card(text);
      await expect(pending).toHaveCount(1);
      await pending.scrollIntoViewIfNeeded();
      expect(await noSidewaysScroll(page)).toBe(true);
      await reviewScreen(page, name, { touch: pending });
      await pending.getByTestId("agent-card-approve").click();
      const confirm = page.getByTestId("agent-card-confirm");
      await expect(confirm).toContainText("change now, with your permissions");
      // The agent hears the decision on a turn of its own.
      await untilIdle(() => confirm.getByTestId("agent-card-confirm-submit").click());
      await expect(pending).toHaveCount(0);
    };

    // ---- Human resources from nothing: the read says what is missing, one card turns it on
    const access = () => json<{ setUp: boolean }>(admin, "/hr/access");
    const read = await ask("¿Puedes configurar recursos humanos?", { action: "read", area: "hr" });
    expect(read.settings?.canChange).toBe(true);
    if (!(await access()).setUp) {
      expect(read.settings?.missing.length).toBeGreaterThan(0);
      await ask("Sí, déjalo listo", {
        action: "change",
        changes: [{ op: "hr.setup", values: { preset: "A" } }],
      });
      expect((await access()).setUp, "nothing changes before the approval").toBe(false);
      await approveOnCard("Human resources", "adr0161-hr-setup-card");
      await expect.poll(async () => (await access()).setUp, { timeout: 60_000 }).toBe(true);
    }

    // ---- the vacation days and a work calendar, together on one card
    const vacation = async () =>
      (await json<Policy[]>(admin, "/hr/absence-policies")).find(
        (p) => p.typeKey === "vacation" && p.groupId === null,
      )?.daysPerYearHalves;
    const calendar = `Madrid ${days}-${Date.now().toString(36)}`;
    await ask(`Pon ${days} días de vacaciones para todos y el calendario de Madrid`, {
      action: "change",
      changes: [
        { op: "hr.time_off", values: { daysPerYear: days } },
        {
          op: "hr.calendar.create",
          values: { name: calendar, holidays: [{ date: "2027-05-03", name: "Comunidad de Madrid" }] },
        },
      ],
    });
    expect(await vacation()).not.toBe(days * 2);
    await approveOnCard(calendar, "adr0161-hr-vacation-card");
    await expect.poll(vacation).toBe(days * 2);
    expect((await json<{ name: string }[]>(admin, "/hr/calendars")).map((c) => c.name)).toContain(calendar);

    // ---- a setting of their own, decided in the approval's review
    const change = await ask("Me he mudado, pon mi hora de aquí", {
      action: "change",
      changes: [{ op: "me.time_zone", values: { timeZone: zone } }],
    });
    await page.goto(`${BASE_URL}/agent/approvals`);
    const item = inboxItem(page, String(change.approvalId));
    await expect(item).toContainText("Settings");
    await item.getByTestId("approval-item-open").click();
    const review = page.getByTestId("settings-change-review");
    await expect(review).toContainText(zone);
    // The Approvals page and its counter know this request too, not only the agent's own inbox.
    const waiting = await json<{ total?: number }>(
      admin,
      "/approvals?role=decider&status=pending&kinds=settings.change",
    );
    expect(waiting.total).toBe(1);
    if (!mobile) await expect(page.getByText("Nothing to review")).toHaveCount(0);
    await reviewScreen(page, "adr0161-settings-review", { touch: review });
    await review.getByRole("button", { name: "Apply changes" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Apply changes" }).click();
    await expect(review).toContainText("Settings changed");

    // ---- once they said it themselves, it is done: a receipt in the chat and nothing to accept (ADR-0150)
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${bot.dmId}`);
    const day = mobile ? 18 : 19;
    const done = await ask(`Que las cuentas del mes se hagan el día ${day}`, {
      action: "change",
      changes: [{ op: "hr.settings", values: { calcDay: day } }],
      allowed_by_message: "current",
    });
    expect(done).toMatchObject({ status: "applied" });
    expect((await json<{ calcDay: number }>(admin, "/hr/settings")).calcDay).toBe(day);
    const receipt = page.getByTestId("chat-receipt").last();
    await expect(receipt).toContainText("Human resources");
    await expect(card("Human resources")).toHaveCount(0);
    await receipt.scrollIntoViewIfNeeded();
    expect(await noSidewaysScroll(page)).toBe(true);
    await reviewScreen(page, "adr0161-applied-receipt", { touch: receipt });

    // ---- who is paid and how always shows its card, and their yes in the chat decides it
    type Route = { id: string; name: string; commissionPercent: string };
    const provider = async () =>
      (await json<Route[]>(admin, "/hr/pay-routes")).find((route) => route.name === "Provider");
    const commission = mobile ? "1.5" : "1.25";
    const pay = await ask(`Sube la comisión del proveedor al ${commission} %`, {
      action: "change",
      changes: [
        {
          op: "hr.pay_route.update",
          id: (await provider())?.id,
          values: { commissionPercent: commission },
        },
      ],
      allowed_by_message: "current",
    });
    expect(pay).toMatchObject({ status: "proposed" });
    const waitingPay = card("Commission");
    await expect(waitingPay).toHaveCount(1);
    expect(Number((await provider())?.commissionPercent)).not.toBe(Number(commission));
    await waitingPay.scrollIntoViewIfNeeded();
    await reviewScreen(page, "adr0161-pay-card", { touch: waitingPay });
    const box = page.getByTestId("composer");
    await box.fill('Sí, adelante [[call ocw_approval_answer {"outcome":"approved"}]]');
    await untilIdle(() => box.press("Enter"));
    await expect.poll(async () => Number((await provider())?.commissionPercent)).toBe(Number(commission));
    await expect(waitingPay).toHaveCount(0);

    // The agent hears each decision, so it can go on by itself.
    const answers = (await messagesOf(admin, bot.dmId)).filter((m) => m.authorKind === "agent");
    expect(answers.length).toBeGreaterThan(2);
  } finally {
    await context.close();
    await cell.stop();
    await admin.dispose();
  }
});
