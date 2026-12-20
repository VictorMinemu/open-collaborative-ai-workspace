import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, expectChannelLanding, openAs, SAM } from "../support/actors";
import { installNotificationRecorder, osNotifications } from "../support/agent-dock";
import {
  answeredChat,
  exchange,
  freshNamedAgent,
  reviewScreen,
  samApi,
  startCell,
} from "../support/agent-section";
import { ANA, fixedEntry, noticeRow, samWithFreshAgent, sendNotice } from "../support/approvals-notices";
import { cellToken } from "../support/bot-tools";
import {
  captureWithToasts,
  muteKind,
  noticeCount,
  noticeEventsIn,
  noticePrefs,
  noticesOf,
  orgIdOf,
  patchNotice,
  recordToasts,
  resetNotices,
  seedNotice,
  socketFrames,
  toastsWith,
  toastWith,
  unseenCount,
} from "../support/notices";
import { ADMIN } from "./env";

/**
 * Notices end to end (07.24, AGS2-02, AGS2-06; D-05…D-09, D-25, D-30). On the real stack with the fake cell and the job
 * workers: a personal agent sends its owner a notice through `ocw_notice` (the real API decides and writes it), the
 * Notices entry counts it, `/agent/notices` shows it as plain text and Done moves it to Done (the tracer); a notice
 * snoozed from its row leaves Open, and one snoozed for about a minute comes back through the `notice.unsnooze` job unseen,
 * raising the count and toasting once; a muted kind's next note is never written until it is unmuted in Notice
 * settings; Clear all moves every open notice to Done and leaves snoozed ones; with the daily summary on, notes arrive
 * silently and `POST /test/notices/digest-now` delivers one "Daily summary: 2 notices" that counts and toasts once; an
 * agent opening a chat raises one notice and one OS popup and no bell row; and nobody else (another member, an admin)
 * sees a person's notices in the page, the count, by id or on their socket, while the person's own frames carry ids
 * only. Then the 11 `0724-notice*` review screens of UI-SPEC § Screenshots at 390 and 1440, light and dark.
 *
 * Each journey and screen starts from Sam's notices reset (`resetNotices`: no rows, nothing muted, no daily summary), so
 * the desktop and mobile projects never share Done, Snoozed or today's summary.
 */

test.describe.configure({ mode: "serial" });

/** Rows of the Notices page (any tab). */
const rows = (page: Page) => page.getByTestId("notice-row");

/** Whether the row's own icons show (from 1024); below, Snooze and Mark as seen live in More. */
const wideRows = (page: Page) => (page.viewportSize()?.width ?? 1440) >= 1024;

/** Sam's API context, his id, his only personal agent recreated as "Nova", and his notices reset. */
async function samWithNova(): Promise<{
  sam: APIRequestContext;
  samId: string;
  orgId: string;
  nova: { id: string; dmId: string; name: string };
}> {
  const { sam, samId } = await samApi();
  const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  await resetNotices(sam, samId);
  return { sam, samId, orgId: await orgIdOf(samId), nova };
}

/** Opens a row's More menu (dropdown from 640, sheet below); the menu. */
async function openRowMenu(page: Page, row: Locator): Promise<Locator> {
  if (wideRows(page)) await row.hover();
  await row.getByTestId("notice-more").click();
  const menu = page.getByTestId("notice-row-menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Opens a row's Snooze menu: the row's alarm clock from 1024, More › Snooze… (a sheet) below; the menu. */
async function openSnoozeMenu(page: Page, row: Locator): Promise<Locator> {
  if (wideRows(page)) {
    await row.hover();
    await row.getByTestId("notice-snooze").click();
  } else {
    const menu = await openRowMenu(page, row);
    await menu.getByTestId("notice-snooze").click();
  }
  const snooze = page.getByTestId("snooze-menu");
  await expect(snooze).toBeVisible();
  await expect(snooze.getByTestId("snooze-1h")).toBeVisible();
  return snooze;
}

/** Switches the Notices page to a tab. */
async function showTab(page: Page, name: "Open" | "Snoozed" | "Done"): Promise<void> {
  await page.getByTestId("notices-tabs").getByRole("tab", { name }).click();
  await expect(page.getByTestId("notices-tabs").getByRole("tab", { name })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

/** Opens Notice settings from the page's band; the sheet. */
async function openSettings(page: Page): Promise<Locator> {
  await page.getByTestId("notices-settings").click();
  const sheet = page.getByTestId("notice-settings-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("notice-digest-switch")).toBeVisible({ timeout: 15_000 });
  return sheet;
}

/** The Notices page, loaded (rows, or the empty state). */
async function gotoNotices(page: Page, tab: "open" | "snoozed" | "done" = "open"): Promise<void> {
  await page.goto(`${BASE_URL}/agent/notices${tab === "open" ? "" : `?tab=${tab}`}`);
  await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "notices", { timeout: 15_000 });
  await expect(rows(page).first().or(page.locator('[data-testid="notices-empty"]'))).toBeVisible({
    timeout: 15_000,
  });
}

/** Sam's count where the person reads it: the API, and the Notices entry when it shows (from 1024 beside the page). */
async function expectUnseen(page: Page, sam: APIRequestContext, n: number): Promise<void> {
  await expect.poll(() => unseenCount(sam), { timeout: 15_000, message: "the API's unseen count" }).toBe(n);
  if (wideRows(page) && (await fixedEntry(page, "notices").isVisible())) {
    await expect.poll(() => noticeCount(page), { timeout: 15_000, message: "the Notices entry" }).toBe(n);
  }
}

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

/** In a moment from now (ms precision, as the API stores a snooze). */
const inMs = (ms: number) => new Date(Date.now() + ms);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Moves every open notice of Sam's to Done, so the counts below are this test's alone. */
async function clearOpenNotices(sam: APIRequestContext): Promise<void> {
  const res = await sam.post("/api/v1/me/notices/clear-all");
  expect(res.ok(), `clear Sam's notices: ${res.status()}`).toBe(true);
}

test("tracer: Sam's agent sends him a notice, he reads it in Notices and moves it to Done", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow in plan 42");
  test.setTimeout(150_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");

  const { sam, agent } = await samWithFreshAgent();
  await clearOpenNotices(sam);
  const cell = await startCell();
  const chatId = await answeredChat(cell, sam, agent.id, "Watch the supplier thread for me");
  const text = `The supplier answered; the contract draft is in your files (${randomUUID().slice(0, 8)}).`;
  let noticeId: string | null;
  try {
    noticeId = await sendNotice(sam, { cell, agentId: agent.id, chatId, text });
  } finally {
    await cell.stop();
  }
  expect(noticeId, "the notice the API wrote").not.toBeNull();
  const id = noticeId as string;

  const { context, page } = await openAs(browser, SAM, info.project.name);
  try {
    // ---- The agent list counts the one new notice
    await page.goto(`${BASE_URL}/agent`);
    const entry = fixedEntry(page, "notices");
    await expect(entry).toHaveAccessibleName("Notices, 1 new", { timeout: 15_000 });

    // ---- The entry opens the Notices page on Open, with the notice as plain text
    await entry.click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/notices`);
    await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "notices");
    await expect(fixedEntry(page, "notices")).toHaveAttribute("aria-current", "page");
    const row = noticeRow(page, id);
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-kind", "agent.notice");
    await expect(row).toHaveAttribute("data-seen", "false");
    await expect(row).toContainText(text);
    // Opening the page marks nothing seen.
    await expect(fixedEntry(page, "notices")).toHaveAccessibleName("Notices, 1 new");

    // ---- Done: the row leaves Open and the count is gone
    await row.getByTestId("notice-done").click();
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId("notices-empty")).toBeVisible();
    await expect(fixedEntry(page, "notices")).toHaveAccessibleName("Notices");

    // ---- The Done tab lists it
    await page.getByTestId("notices-tabs").getByRole("tab", { name: "Done" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/notices?tab=done`);
    await expect(noticeRow(page, id)).toBeVisible();
    await expect(noticeRow(page, id)).toHaveAttribute("data-state", "done");
  } finally {
    await context.close();
    await sam.dispose();
  }
});

// ================================================================ Journeys (D-05…D-09, D-25, D-30)

test.describe("Notice journeys", () => {
  test("snooze: a notice snoozed from its row leaves Open, and one snoozed a minute ahead comes back unseen, counted and toasted once", async ({
    browser,
  }, info) => {
    // The return is the `notice.unsnooze` job at the stored instant (≈ 70 s), then the frame and the toast.
    test.setTimeout(330_000);
    const { sam, samId, orgId, nova } = await samWithNova();
    const first = await seedNotice(orgId, samId, {
      kind: "agent.notice",
      title: "Note from Nova",
      body: "The supplier answered; the contract draft is in your files.",
      agentId: nova.id,
    });
    const back = `Remind me to call the supplier (${randomUUID().slice(0, 8)})`;
    const second = await seedNotice(orgId, samId, {
      kind: "agent.notice",
      title: "Note from Nova",
      body: back,
      agentId: nova.id,
    });
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      // ---- 1 hour from the row: the row leaves Open and waits under Snoozed with "Until …"
      await gotoNotices(page);
      const row = noticeRow(page, first);
      await expect(row).toBeVisible();
      const snooze = await openSnoozeMenu(page, row);
      await snooze.getByTestId("snooze-1h").click();
      await expect(row).toHaveCount(0);
      await expect(toastWith(page, "Snoozed until")).toBeVisible();
      await showTab(page, "Snoozed");
      const snoozed = noticeRow(page, first);
      await expect(snoozed).toHaveAttribute("data-state", "snoozed");
      await expect(snoozed.locator("time")).toContainText("Until ");
      await expect(snoozed).toContainText("Snoozed until");
      const [stored] = (await noticesOf(sam, "snoozed")).filter((n) => n.id === first);
      expect(stored?.state, "the API holds it snoozed").toBe("snoozed");

      // ---- The second note is snoozed to 70 s from now through the API (the job's startAfter is that instant)
      await patchNotice(sam, second, { state: "snoozed", snoozedUntil: inMs(70_000).toISOString() });
      await page.goto(`${BASE_URL}/agent`);
      await expect(fixedEntry(page, "notices")).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => noticeCount(page), { timeout: 15_000 }).toBe(0);
      await recordToasts(page);

      // ---- It comes back by itself: the count rises by one and one toast says so
      await expect
        .poll(() => noticeCount(page), {
          timeout: 180_000,
          intervals: [2_000],
          message: "the snoozed notice back in Open",
        })
        .toBe(1);
      await expect(toastWith(page, back)).toBeVisible({ timeout: 15_000 });
      await expect(toastWith(page, back)).toContainText("Note from Nova");
      // A second toast for the same return would be a second element: wait past any late frame, then count.
      await page.waitForTimeout(3_000);
      expect(await toastsWith(page, back), "one toast for the return").toBe(1);
      expect(await unseenCount(sam)).toBe(1);

      // ---- Back in Open, unseen (not at the top: Open is ordered by creation, a recorded follow-up of UI-SPEC § 6.3)
      await gotoNotices(page);
      const returned = noticeRow(page, second);
      await expect(returned).toBeVisible();
      await expect(returned).toHaveAttribute("data-state", "open");
      await expect(returned).toHaveAttribute("data-seen", "false");
      await expect(returned.getByTestId("notice-unseen-dot")).toHaveCount(1);
      // The first one is still snoozed for its hour.
      await expect(noticeRow(page, first)).toHaveCount(0);
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("mute: Mute “Notes from agents” stops Nova's next note; Unmute in Notice settings brings them back", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
    const { sam, nova } = await samWithNova();
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, nova.id, "Watch the supplier thread for me");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      const firstId = await sendNotice(sam, {
        cell,
        agentId: nova.id,
        chatId,
        text: "The supplier answered.",
      });
      expect(firstId, "the first note").not.toBeNull();
      await gotoNotices(page);
      const row = noticeRow(page, firstId as string);
      await expect(row).toBeVisible();
      await expectUnseen(page, sam, 1);

      // ---- Mute from the row's More menu
      const menu = await openRowMenu(page, row);
      const mute = menu.getByTestId("notice-mute");
      await expect(mute).toHaveText(/Mute “Notes from agents” notices/);
      await mute.click();
      await expect(toastWith(page, "You won't get “Notes from agents” notices.")).toBeVisible();
      await expect.poll(async () => (await noticePrefs(sam)).mutedKinds).toEqual(["agent.notice"]);

      // ---- Nova's next note completes but nothing is written: no row, no count
      const muted = await sendNotice(sam, {
        cell,
        agentId: nova.id,
        chatId,
        text: "The courier is late again.",
      });
      expect(muted, "a muted note is never written").toBeNull();
      await page.waitForTimeout(2_000);
      await expect(rows(page)).toHaveCount(1);
      expect((await noticesOf(sam)).map((n) => n.id)).toEqual([firstId]);
      await expectUnseen(page, sam, 1);

      // ---- Unmute from Notice settings: the row leaves the Muted list and the next note arrives live
      const sheet = await openSettings(page);
      const mutedRow = sheet.locator('[data-testid="notice-muted-row"][data-kind="agent.notice"]');
      await expect(mutedRow).toContainText("Notes from agents");
      await mutedRow.getByTestId("notice-unmute").click();
      await expect(toastWith(page, "Unmuted “Notes from agents”.")).toBeVisible();
      await expect(mutedRow).toHaveCount(0);
      await expect(sheet).toContainText("Nothing muted.");
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      expect((await noticePrefs(sam)).mutedKinds).toEqual([]);

      const again = await sendNotice(sam, {
        cell,
        agentId: nova.id,
        chatId,
        text: "The courier has arrived.",
      });
      expect(again, "delivered again once unmuted").not.toBeNull();
      await expect(noticeRow(page, again as string)).toBeVisible({ timeout: 15_000 });
      await expect(noticeRow(page, again as string)).toContainText("The courier has arrived.");
      await expectUnseen(page, sam, 2);
    } finally {
      await closeAll(context);
      await cell.stop();
      await sam.dispose();
    }
  });

  test("Clear all: three open notices move to Done in one confirmed step; a snoozed one stays snoozed", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const { sam, samId, orgId, nova } = await samWithNova();
    const open = [
      await seedNotice(orgId, samId, {
        kind: "automation.run_failed",
        title: "«Weekly sales report» failed",
        agentId: nova.id,
      }),
      await seedNotice(orgId, samId, {
        kind: "task.finished",
        title: "Nova finished «Supplier review»",
        agentId: nova.id,
      }),
      await seedNotice(orgId, samId, {
        kind: "agent.notice",
        title: "Note from Nova",
        body: "The contract draft is ready.",
        agentId: nova.id,
      }),
    ];
    const snoozedId = await seedNotice(
      orgId,
      samId,
      {
        kind: "agent.notice",
        title: "Note from Nova",
        body: "Call me tomorrow.",
        agentId: nova.id,
        state: "snoozed",
        snoozedUntil: inMs(DAY),
      },
      sam,
    );
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page);
      await expect(rows(page)).toHaveCount(3);
      await page.getByTestId("notices-clear-all").click();
      const dialog = page.getByTestId("notices-clear-all-dialog");
      await expect(dialog).toContainText("Clear all notices?");
      await expect(dialog).toContainText("3 notices move to Done. Snoozed notices stay snoozed.");
      await dialog.getByTestId("notices-clear-all-confirm").click();
      await expect(dialog).toBeHidden();

      await expect(page.getByTestId("notices-empty")).toContainText("You're all caught up");
      await expect(toastWith(page, "Moved 3 notices to Done")).toBeVisible();
      await expect(page.getByTestId("notices-clear-all")).toHaveCount(0);
      await expectUnseen(page, sam, 0);

      await showTab(page, "Done");
      for (const id of open) await expect(noticeRow(page, id)).toHaveAttribute("data-state", "done");
      await expect(rows(page)).toHaveCount(3);
      await showTab(page, "Snoozed");
      await expect(noticeRow(page, snoozedId)).toHaveAttribute("data-state", "snoozed");
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("daily summary: notes arrive quietly while it is on, then one “Daily summary: 2 notices” counts and toasts once", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
    const { sam, nova } = await samWithNova();
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, nova.id, "Keep an eye on the suppliers");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      // ---- Turn it on in Notice settings
      await gotoNotices(page);
      const sheet = await openSettings(page);
      const toggle = sheet.getByTestId("notice-digest-switch");
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await expect(toastWith(page, "Daily summary on")).toBeVisible();
      await expect.poll(async () => (await noticePrefs(sam)).digestEnabled).toBe(true);
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();

      // ---- Somewhere a notice would toast: a channel
      await page.goto(`${BASE_URL}/chat`);
      await expectChannelLanding(page);
      await recordToasts(page);

      // ---- Two notes arrive silently: in Open, no count, no toast
      const quiet: string[] = [];
      for (const text of ["The supplier answered.", "The courier is late again."]) {
        const id = await sendNotice(sam, { cell, agentId: nova.id, chatId, text });
        expect(id, `the quiet note "${text}"`).not.toBeNull();
        quiet.push(id as string);
      }
      const listed = await noticesOf(sam);
      for (const id of quiet) expect(listed.find((n) => n.id === id)?.silent, `${id} is silent`).toBe(true);
      expect(await unseenCount(sam)).toBe(0);
      await page.waitForTimeout(3_000);
      expect(await toastsWith(page, "Note from Nova"), "no toast for a quiet note").toBe(0);

      // ---- The summary now (the test route composes it as Sam, once per local date)
      const res = await sam.post("/api/v1/test/notices/digest-now");
      expect(res.status(), `digest-now: ${await res.text()}`).toBe(200);
      const { noticeId } = (await res.json()) as { noticeId: string | null };
      expect(noticeId, "the summary was written").not.toBeNull();
      await expect(toastWith(page, "Daily summary: 2 notices")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(3_000);
      expect(await toastsWith(page, "Daily summary: 2 notices"), "one toast for the summary").toBe(1);
      expect(await unseenCount(sam)).toBe(1);

      // ---- In Open: the summary with its two lines, and the quiet notes still there
      await gotoNotices(page);
      const summary = noticeRow(page, noticeId as string);
      await expect(summary).toHaveAttribute("data-kind", "digest.daily");
      await expect(summary).toContainText("Daily summary: 2 notices");
      const body = summary.getByTestId("notice-body");
      await expect(body).toHaveText(/• Note from Nova\s*• Note from Nova/);
      for (const id of quiet) await expect(noticeRow(page, id)).toBeVisible();
      await expectUnseen(page, sam, 1);
    } finally {
      await closeAll(context);
      await cell.stop();
      await sam.dispose();
    }
  });

  test("agent-opened chat: Nova opens a chat, Sam gets one notice and one OS popup, and no bell row", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
    const { sam, nova } = await samWithNova();
    // Web popups on, no Do not disturb (the popup's own gates, UI-SPEC § 9.3).
    const prefs = await sam.put("/api/v1/notification-prefs", {
      data: { dndUntil: null, desktopEnabled: true, webEnabled: true, defaultLevel: "mentions" },
    });
    expect(prefs.ok(), "notification prefs").toBe(true);
    const cell = await startCell();
    const { context, page } = await openAs(browser, SAM, info.project.name);
    // Every page of the context records the OS popups it asks for (from the next navigation on).
    await context.addInitScript(installNotificationRecorder);
    try {
      await page.goto(`${BASE_URL}/chat`);
      await expectChannelLanding(page);
      expect((await osNotifications(page)).notes).toEqual([]);

      // ---- Nova opens a chat (`ocw_chat_open` in Sam's chat with it; Sam stays in the channel)
      const title = `Supplier follow-up ${randomUUID().slice(0, 4)}`;
      const before = cell.chatOpenRequests.length;
      await exchange(
        sam,
        nova.dmId,
        `Please keep the supplier follow-up apart. [[call ocw_chat_open {"title":"${title}","emoji":"handshake","message":"I opened this chat to track the supplier follow-up."}]]`,
      );
      await expect.poll(() => cell.chatOpenRequests.length, { timeout: 15_000 }).toBe(before + 1);
      const openedId = String(
        (cell.chatOpenRequests[before]?.body as { conversationId?: string } | null)?.conversationId,
      );
      expect(openedId).toMatch(/^[0-9a-f-]{36}$/);

      // ---- One notice "Nova opened «…»", linking to the chat
      let notice: { id: string; title: string } | undefined;
      await expect
        .poll(
          async () => {
            notice = (await noticesOf(sam)).find(
              (n) =>
                n.kind === "system.agent_chat_opened" &&
                n.link?.kind === "conversation" &&
                n.link.conversationId === openedId,
            );
            return notice?.title ?? "";
          },
          { timeout: 15_000, message: "the system.agent_chat_opened notice" },
        )
        .toBe(`Nova opened «${title}»`);
      const opened = (await noticesOf(sam)).filter((n) => n.kind === "system.agent_chat_opened");
      expect(opened, "exactly one notice for the opened chat").toHaveLength(1);

      // ---- One OS popup with that title, tagged with the notice's id
      const popupTitle = `Nova opened «${title}»`;
      await expect
        .poll(async () => (await osNotifications(page)).notes.filter((n) => n.title === popupTitle).length, {
          timeout: 15_000,
          message: "the OS popup",
        })
        .toBe(1);
      await page.waitForTimeout(2_000);
      const popups = (await osNotifications(page)).notes.filter((n) => n.title === popupTitle);
      expect(popups).toEqual([{ title: popupTitle, body: "", tag: (notice as { id: string }).id }]);

      // ---- No bell row for it (D-30: the notice replaces it)
      const bell = (await (await sam.get("/api/v1/notifications?filter=all")).json()) as {
        items: Array<{ kind: string; conversation: { id: string } }>;
      };
      expect(bell.items.some((n) => n.kind === "agent_chat_opened" && n.conversation.id === openedId)).toBe(
        false,
      );

      // ---- And it is in Open
      await gotoNotices(page);
      const row = noticeRow(page, (notice as { id: string }).id);
      await expect(row).toHaveAttribute("data-kind", "system.agent_chat_opened");
      await expect(row).toContainText(popupTitle);
    } finally {
      await closeAll(context);
      await cell.stop();
      await sam.dispose();
    }
  });

  test("privacy: Ana and an admin never see Sam's notices; Sam's frames carry ids only", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
    const { sam, samId, orgId, nova } = await samWithNova();
    const admin = await apiAs(ADMIN);
    const anaId = await ensureMember(admin, ANA, "standard");
    const ana = await apiAs(ANA);
    await resetNotices(ana, anaId);
    const secret = `Payroll moves to Friday (${randomUUID().slice(0, 8)})`;
    const seeded = [
      await seedNotice(orgId, samId, {
        kind: "agent.notice",
        title: "Note from Nova",
        body: secret,
        agentId: nova.id,
      }),
      await seedNotice(orgId, samId, {
        kind: "system.account_needs_sign_in",
        title: "A Claude account needs to sign in again",
        link: { kind: "account_pool" },
      }),
    ];
    const cell = await startCell();
    const chatId = await answeredChat(cell, sam, nova.id, "Keep the payroll notes for me");
    const samSide = await openAs(browser, SAM, info.project.name);
    const anaSide = await openAs(browser, ANA, info.project.name);
    try {
      // ---- Both pages record every frame from their next connection
      const samFrames = socketFrames(samSide.page);
      const anaFrames = socketFrames(anaSide.page);
      await samSide.page.goto(`${BASE_URL}/chat`);
      await expectChannelLanding(samSide.page);
      await gotoNotices(anaSide.page);

      // ---- Ana's page and count: none of Sam's
      await expect(anaSide.page.getByTestId("notices-empty")).toContainText("You're all caught up");
      for (const id of seeded) await expect(noticeRow(anaSide.page, id)).toHaveCount(0);
      expect(await unseenCount(ana)).toBe(0);
      expect(await noticesOf(ana)).toEqual([]);

      // ---- By id: 404 for Ana and for an admin (notices are never an admin's to read)
      for (const id of seeded) {
        expect((await ana.get(`/api/v1/me/notices/${id}`)).status(), `Ana reads ${id}`).toBe(404);
        expect((await admin.get(`/api/v1/me/notices/${id}`)).status(), `an admin reads ${id}`).toBe(404);
        expect(
          (await ana.patch(`/api/v1/me/notices/${id}`, { data: { state: "done" } })).status(),
          `Ana moves ${id}`,
        ).toBe(404);
      }
      expect((await noticesOf(admin)).map((n) => n.id).filter((id) => seeded.includes(id))).toEqual([]);

      // ---- A live note for Sam: his socket gets its id, Ana's gets nothing of his
      const text = `The payroll file is ready (${randomUUID().slice(0, 8)})`;
      const live = await sendNotice(sam, { cell, agentId: nova.id, chatId, text });
      expect(live, "the live note").not.toBeNull();
      const liveId = live as string;
      await expect
        .poll(() => noticeEventsIn(samFrames).some((e) => e.data.noticeId === liveId), {
          timeout: 15_000,
          message: "notice.created on Sam's socket",
        })
        .toBe(true);
      await anaSide.page.waitForTimeout(2_000);
      const samIds = [...seeded, liveId];
      for (const id of samIds) {
        expect(
          anaFrames.some((f) => f.includes(id)),
          `a frame on Ana's socket carries ${id}`,
        ).toBe(false);
      }
      await expect(rows(anaSide.page)).toHaveCount(0);
      expect(await unseenCount(ana)).toBe(0);

      // ---- Sam's notice frames: ids, kind and silence only; never the title or the text
      const created = noticeEventsIn(samFrames).filter(
        (e) => e.type === "notice.created" && e.data.noticeId === liveId,
      );
      expect(created.length, "notice.created for the live note").toBeGreaterThanOrEqual(1);
      for (const e of created) {
        expect(e.topic).toBe(`user:${samId}`);
        expect(Object.keys(e.data).sort()).toEqual(["kind", "noticeId", "silent"]);
      }
      for (const e of noticeEventsIn(samFrames)) {
        const json = JSON.stringify(e);
        expect(json, `${e.type} carries no title`).not.toContain("Note from Nova");
        expect(json, `${e.type} carries no text`).not.toContain(text);
        expect(json, `${e.type} carries no text`).not.toContain(secret);
      }
    } finally {
      await closeAll(samSide.context, anaSide.context);
      await cell.stop();
      await ana.dispose();
      await admin.dispose();
      await sam.dispose();
    }
  });
});

// ================================================================ Review screens (AGS2-06, UI-SPEC § Screenshots)

/**
 * The Open tab of UI-SPEC § 6.1, oldest first so the newest (the unseen note) is on top: a security system notice, a
 * reminder with its note, a seen automation failure (dimmed) and Nova's unseen note with its text. Returns their ids.
 */
async function seedOpenTab(
  sam: APIRequestContext,
  orgId: string,
  samId: string,
  nova: { id: string; dmId: string },
): Promise<{ security: string; reminder: string; failed: string; note: string }> {
  const security = await seedNotice(orgId, samId, {
    kind: "system.account_needs_sign_in",
    title: "A Claude account needs to sign in again",
    link: { kind: "account_pool" },
  });
  const reminder = await seedNotice(orgId, samId, {
    kind: "reminder",
    title: "Reminder «Call the supplier»",
    body: "Ask about the new prices and who signs the renewal.",
    agentId: nova.id,
  });
  const failed = await seedNotice(
    orgId,
    samId,
    { kind: "automation.run_failed", title: "«Weekly sales report» failed", agentId: nova.id, seen: true },
    sam,
  );
  const note = await seedNotice(orgId, samId, {
    kind: "agent.notice",
    title: "Note from Nova",
    body: "The supplier answered; the contract draft is in your files.",
    agentId: nova.id,
    link: { kind: "conversation", conversationId: nova.dmId },
  });
  return { security, reminder, failed, note };
}

test.describe("Notices review screens", () => {
  test("Open, its snooze menu and pick dialog, a security notice's menu, and the Clear all dialog", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const mobile = info.project.name === "mobile";
    const { sam, samId, orgId, nova } = await samWithNova();
    const ids = await seedOpenTab(sam, orgId, samId, nova);
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page);
      await expect(rows(page)).toHaveCount(4);
      await expect(rows(page).first()).toHaveAttribute("data-id", ids.note);
      await expect(noticeRow(page, ids.note)).toHaveAttribute("data-seen", "false");
      await expect(noticeRow(page, ids.failed)).toHaveAttribute("data-seen", "true");
      await expect(noticeRow(page, ids.reminder).getByTestId("notice-body")).toContainText("new prices");
      await expect(noticeRow(page, ids.security).locator('[data-source-icon="security"]')).toBeVisible();
      await expectUnseen(page, sam, 3);
      await reviewScreen(page, "0724-notices");

      // ---- Snooze menu on Nova's note (a dropdown at 1440, a sheet at 390), with resolved times
      const snooze = await openSnoozeMenu(page, noticeRow(page, ids.note));
      await expect(snooze).toContainText("Snooze until");
      await expect(snooze.getByTestId("snooze-tomorrow")).toContainText("Tomorrow 9:00");
      await expect(snooze.getByTestId("snooze-monday")).toContainText("Next Monday 9:00");
      await reviewScreen(page, "0724-notices-snooze", mobile ? { touch: '[data-testid="snooze-menu"]' } : {});

      // ---- Pick a date and time…: the zone hint and the live preview
      await snooze.getByTestId("snooze-pick").click();
      const pick = page.getByTestId("snooze-pick-dialog");
      await expect(pick).toBeVisible();
      await expect(pick).toContainText("Snooze until");
      await expect(pick).toContainText(/In .+\(.+\)\./);
      await expect(pick).toContainText("Returns");
      await expect(pick.getByTestId("snooze-pick-submit")).toBeEnabled();
      await reviewScreen(page, "0724-notices-snooze-pick", { touch: '[data-testid="snooze-pick-dialog"]' });
      await pick.getByRole("button", { name: "Cancel" }).click();
      await expect(pick).toBeHidden();
      await expect(noticeRow(page, ids.note)).toBeVisible();

      // ---- The security notice's menu: Mute is disabled and says why
      const menu = await openRowMenu(page, noticeRow(page, ids.security));
      const mute = menu.getByTestId("notice-mute");
      await expect(mute).toHaveAttribute("aria-disabled", "true");
      await expect(mute).toContainText("Mute “Account sign-in” notices");
      await expect(mute).toContainText("Security notices can't be muted.");
      await reviewScreen(
        page,
        "0724-notices-menu",
        mobile ? { touch: '[data-testid="notice-row-menu"]' } : {},
      );
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();

      // ---- Clear all's confirmation
      await page.getByTestId("notices-clear-all").click();
      const dialog = page.getByTestId("notices-clear-all-dialog");
      await expect(dialog).toContainText("4 notices move to Done. Snoozed notices stay snoozed.");
      await expect(dialog.getByTestId("notices-clear-all-cancel")).toBeFocused();
      await reviewScreen(page, "0724-notices-clear-all", {
        touch: '[data-testid="notices-clear-all-dialog"]',
      });
      await dialog.getByTestId("notices-clear-all-cancel").click();
      await expect(dialog).toBeHidden();
      await expect(rows(page)).toHaveCount(4);
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("Snoozed with “Until …” and Done with Move back to Open and the 30-day line", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const { sam, samId, orgId, nova } = await samWithNova();
    const snoozed = [
      await seedNotice(
        orgId,
        samId,
        {
          kind: "agent.notice",
          title: "Note from Nova",
          body: "Call the supplier about the renewal.",
          agentId: nova.id,
          state: "snoozed",
          snoozedUntil: inMs(DAY),
        },
        sam,
      ),
      await seedNotice(
        orgId,
        samId,
        {
          kind: "automation.paused",
          title: "«Weekly sales report» was paused after 3 failed runs",
          agentId: nova.id,
          state: "snoozed",
          snoozedUntil: inMs(3 * DAY),
        },
        sam,
      ),
    ];
    const done = [
      await seedNotice(
        orgId,
        samId,
        { kind: "task.finished", title: "Nova finished «Supplier review»", agentId: nova.id, state: "done" },
        sam,
      ),
      await seedNotice(
        orgId,
        samId,
        {
          kind: "agent.notice",
          title: "Note from Nova",
          body: "The invoices for September are filed.",
          agentId: nova.id,
          state: "done",
        },
        sam,
      ),
      await seedNotice(
        orgId,
        samId,
        {
          kind: "automation.done",
          title: "«Q3 close checklist» finished its last run",
          agentId: nova.id,
          state: "done",
        },
        sam,
      ),
    ];
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page, "snoozed");
      await expect(rows(page)).toHaveCount(2);
      // Soonest return first.
      await expect(rows(page).first()).toHaveAttribute("data-id", snoozed[0] as string);
      for (const id of snoozed) {
        await expect(noticeRow(page, id).locator("time")).toContainText("Until ");
        await expect(noticeRow(page, id).getByTestId("notice-unsnooze")).toBeVisible();
      }
      await reviewScreen(page, "0724-notices-snoozed");

      await showTab(page, "Done");
      await expect(rows(page)).toHaveCount(3);
      for (const id of done) await expect(noticeRow(page, id).getByTestId("notice-reopen")).toBeVisible();
      await expect(page.getByText("Done notices are deleted after 30 days.")).toBeVisible();
      await reviewScreen(page, "0724-notices-done");
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("Notice settings: the daily summary on at 09:00 and two muted kinds", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const mobile = info.project.name === "mobile";
    const { sam, samId, orgId, nova } = await samWithNova();
    await seedOpenTab(sam, orgId, samId, nova);
    const put = await sam.put("/api/v1/me/notice-preferences", {
      data: { digestEnabled: true, digestTime: "09:00" },
    });
    expect(put.ok(), `summary on: ${put.status()}`).toBe(true);
    await muteKind(sam, "agent.notice");
    await muteKind(sam, "automation.run_failed");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page);
      const sheet = await openSettings(page);
      await expect(sheet.getByTestId("notice-digest-switch")).toBeChecked();
      await expect(sheet.getByTestId("notice-digest-time")).toHaveValue("09:00");
      await expect(sheet.getByTestId("notice-digest-time")).toBeEnabled();
      await expect(sheet.getByTestId("notice-muted-row")).toHaveCount(2);
      await expect(sheet).toContainText("Notes from agents");
      await expect(sheet).toContainText("Failed runs");
      await expect(sheet.getByRole("link", { name: /Change it in Profile/ })).toHaveAttribute(
        "href",
        "/settings/profile#time-zone",
      );
      await reviewScreen(
        page,
        "0724-notices-settings",
        mobile ? { touch: '[data-testid="notice-settings-sheet"]' } : {},
      );
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("a Daily summary expanded with Show more", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const { sam, samId, orgId, nova } = await samWithNova();
    await seedOpenTab(sam, orgId, samId, nova);
    // A digest is projected from the audience's original quiet notices. A stored
    // summary body alone cannot authorize an old automation title.
    const prefs = await sam.put("/api/v1/me/notice-preferences", {
      data: { digestEnabled: true, digestTime: "23:59" },
    });
    expect(prefs.ok()).toBe(true);
    for (const entry of [
      { kind: "agent.notice", title: "Delivery received" },
      { kind: "agent.notice", title: "Checklist updated" },
      { kind: "system.agent_chat_opened", title: "Nova opened «Q1 launch plan»" },
      { kind: "agent.notice", title: "Note from Nova" },
      { kind: "task.finished", title: "Nova finished «Supplier review»" },
      { kind: "automation.run_failed", title: "«Weekly sales report» failed" },
      { kind: "agent.notice", title: "Note from Nova" },
    ] as const) {
      await seedNotice(orgId, samId, { ...entry, agentId: nova.id });
    }
    const composed = await sam.post("/api/v1/test/notices/digest-now");
    expect(composed.status()).toBe(200);
    const { noticeId: summary } = (await composed.json()) as { noticeId: string | null };
    if (!summary) throw new Error("The seven quiet notices need a daily summary");
    const notices = await noticesOf(sam);
    expect(notices.filter((n) => n.silent)).toHaveLength(7);
    const digest = notices.find((n) => n.id === summary);
    expect(digest?.title).toBe("Daily summary: 7 notices");
    expect(digest?.body).toContain("An automated check needs attention.");
    expect(digest?.body).not.toContain("Weekly sales report");
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page);
      const row = noticeRow(page, summary);
      await expect(rows(page).first()).toHaveAttribute("data-id", summary);
      await expect(row).toHaveAttribute("data-kind", "digest.daily");
      await expect(row).toContainText("Daily summary");
      const more = row.getByRole("button", { name: "Show more" });
      await expect(more).toBeVisible();
      await more.click();
      await expect(row.getByRole("button", { name: "Show less" })).toBeVisible();
      await expect(row.getByTestId("notice-body")).toContainText("and 2 more");
      await expect(row).toContainText("Nova finished «Supplier review»");
      await expect(row).toContainText("An automated check needs attention.");
      await expect(row).not.toContainText("Weekly sales report");
      await reviewScreen(page, "0724-notices-summary");
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("You're all caught up", async ({ browser }, info) => {
    test.setTimeout(120_000);
    const { sam } = await samWithNova();
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      await gotoNotices(page);
      const empty = page.getByTestId("notices-empty");
      await expect(empty).toContainText("You're all caught up");
      await expect(empty).toContainText("Notices from your agents, automations and tasks show up here.");
      await expect(page.getByTestId("notices-clear-all")).toHaveCount(0);
      await reviewScreen(page, "0724-notices-empty");
    } finally {
      await closeAll(context);
      await sam.dispose();
    }
  });

  test("a reminder's toast with Open over Nova's chat", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const { sam, nova } = await samWithNova();
    const created = await sam.post("/api/v1/automations", {
      data: {
        name: "Call the supplier",
        agentId: nova.id,
        actionKind: "reminder",
        reminderNote: "Ask about the new prices and who signs the renewal.",
        trigger: { kind: "schedule", schedule: { cron: "0 9 * * *", timeZone: "Europe/Madrid" } },
        target: { kind: "dm" },
      },
    });
    expect(created.status(), `create the reminder: ${await created.text()}`).toBe(201);
    const reminderId = ((await created.json()) as { automation: { id: string } }).automation.id;
    const { context, page } = await openAs(browser, SAM, info.project.name);
    try {
      // The clock is faked before the chat loads, so the capture can hold the toast (its 10 s timer paused).
      await page.clock.install();
      await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
      await expect(page.getByTestId("composer")).toBeVisible({ timeout: 15_000 });

      // ---- The reminder fires now (its run writes the reminder notice; the frame raises the toast)
      const run = await sam.post(`/api/v1/automations/${reminderId}/run`);
      expect(run.status(), `run the reminder: ${await run.text()}`).toBe(202);
      const toast = toastWith(page, "Reminder «Call the supplier»");
      await expect(toast).toBeVisible({ timeout: 20_000 });
      await expect(toast).toContainText("Ask about the new prices");
      await expect(toast.getByRole("button", { name: "Open" })).toBeVisible();
      await captureWithToasts(page, "0724-notice-toast");
    } finally {
      await closeAll(context);
      await sam.delete(`/api/v1/automations/${reminderId}`).catch(() => undefined);
      await sam.dispose();
    }
  });
});
