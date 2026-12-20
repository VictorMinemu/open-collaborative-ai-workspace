import { expect, type Page, test } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { controlMeetings, meetingApi, meetingWorld, modelAction } from "../support/chmu-meeting-world";
import { expectNoSidewaysScroll } from "../support/layout";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(235000);
const start = async (f: Awaited<ReturnType<typeof meetingWorld>>, page: Page) => {
  await f.open(page);
  await page.getByRole("button", { name: "Upcoming", exact: true }).click();
  await page.getByLabel("Calendar account").selectOption(f.work);
  const pending = page.waitForResponse((r) => r.url().endsWith(meetingApi + "/calendar"));
  await page.getByRole("button", { name: "Show meetings" }).click();
  const pageResult = await pending;
  expect(pageResult.status()).toBe(200);
  const { calendar, items } = (await pageResult.json()) as {
    calendar: { id: string };
    items: { id: string }[];
  };
  return { occurrence: items[0]!.id, calendar: calendar.id };
};
const eventControls = (page: Page) => page.getByRole("group", { name: "This meeting", exact: true });
const calendarControls = (page: Page) => page.getByRole("group", { name: "Calendar · primary", exact: true });
const prepare = (page: Page) =>
  calendarControls(page).getByRole("checkbox", { name: "Prepare upcoming briefs" });
const remind = (page: Page) =>
  calendarControls(page).getByRole("checkbox", { name: "Remind me 10 minutes before" });

test("manual private brief, local time, exceptions and cancellation always use the latest calendar revision", async ({
  browser,
}, info) => {
  const f = await meetingWorld();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await controlMeetings({ moveMinutes: 90 });
    const { occurrence } = await start(f, page);
    await expect(prepare(page)).not.toBeChecked();
    await expect(remind(page)).not.toBeChecked();
    await page.getByRole("button", { name: "Show more meetings" }).click();
    await page.getByRole("button", { name: /Design review.*All-day/u }).click();
    await expect(page.getByText(/All-day meetings have no timed alerts/u)).toBeVisible();
    await expect(eventControls(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Back to calendar" }).click();
    await page.getByRole("button", { name: /Design review.*America\/New_York/u }).click();
    const detail = meetingApi + "/occurrences/" + occurrence;
    expect((await f.owner.get(detail)).status()).toBe(404);
    await page.getByRole("button", { name: "Prepare brief", exact: true }).click();
    await modelAction(page, "Prepare brief");
    await expect(page.getByRole("heading", { name: "Private brief" })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText("Source 1 · Calendar event", { exact: true })).toBeVisible();
    await expect(prepare(page)).not.toBeChecked();
    await expect(remind(page)).not.toBeChecked();
    await expectNoSidewaysScroll(page);
    await shot(page, "C/brief-" + info.project.name);
    await prepare(page).click();
    await expect(prepare(page)).toBeChecked();
    const overrides = eventControls(page);
    const prepareOverride = overrides.getByLabel("Prepare a brief"),
      reminderOverride = overrides.getByLabel("Remind me 10 minutes before");
    await expect(prepareOverride).toContainText("Use calendar setting (On)");
    await prepareOverride.selectOption("off");
    await expect(prepareOverride).toHaveValue("off");
    await reminderOverride.selectOption("on");
    await expect(reminderOverride).toHaveValue("on");
    await expect(page.getByText(/^Remind at /u)).toBeVisible();
    await expect(page.getByText(/^Prepare at /u)).toHaveCount(0);
    await prepareOverride.selectOption("inherit");
    await expect(page.getByText(/^Prepare at /u)).toBeVisible();
    // A programmatic select can complete below the fold. Capture the changed
    // overrides and both deadlines, never a second copy of the brief.
    await overrides.scrollIntoViewIfNeeded();
    await expect(prepareOverride).toBeInViewport({ ratio: 1 });
    await expect(reminderOverride).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/^Prepare at /u)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/^Remind at /u)).toBeInViewport({ ratio: 1 });
    await expectNoSidewaysScroll(page);
    await shot(page, "C/preferences-" + info.project.name);
    await controlMeetings({ moveMinutes: 120, revision: 2 });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("Event moved", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Product review" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Private brief" })).toHaveCount(0);
    await controlMeetings({ cancelled: true });
    await page.getByRole("button", { name: "Check meeting again" }).click();
    await expect(page.getByText("Canceled", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Prepare brief", exact: true })).toHaveCount(0);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Stop all schedules" }).click();
    await expect(prepare(page)).not.toBeChecked();
    expect((await controlMeetings()).inferences - f.initial.inferences).toBe(1);
  } finally {
    await context.close();
    await f.close();
  }
});

test("a due worker delivers one personal reminder and a moved event invalidates a previously opened link", async ({
  browser,
}, info) => {
  const f = await meetingWorld();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await controlMeetings({ moveMinutes: -3 });
    const { occurrence, calendar } = await start(f, page);
    await remind(page).click();
    await expect(remind(page)).toBeChecked();
    await expect(prepare(page)).not.toBeChecked();
    const delivered = async () => {
      const result = await f.peer.get("/api/v1/me/notices?tab=open");
      expect(result.ok()).toBe(true);
      const { items } = (await result.json()) as {
        items: { id: string; link: { kind: string; occurrenceId?: string } | null }[];
      };
      return items.filter((i) => i.link?.kind === "meeting" && i.link.occurrenceId === occurrence);
    };
    await expect
      .poll(async () => (await delivered()).length, { timeout: 140000, intervals: [1000, 3000, 5000] })
      .toBe(1);
    const notice = (await delivered())[0]!;
    expect((await f.revoked.get("/api/v1/me/notices/" + notice.id)).status()).toBe(404);
    const href = "/agent/meetings/" + occurrence + "?notice=" + notice.id;
    await page.goto(BASE_URL + "/agent/notices");
    const link = page.locator('a[href="' + href + '"]');
    await expect(link).toBeVisible();
    await expectNoSidewaysScroll(page);
    await shot(page, "C/reminder-" + info.project.name);
    await link.click();
    await expect(page.getByRole("heading", { name: "Design review", exact: true })).toBeVisible();
    await controlMeetings({ moveMinutes: 180, revision: 2 });
    await page.goto(BASE_URL + href);
    await expect(page.getByText("This item is no longer available.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Product review", exact: true })).toHaveCount(0);
    expect(await delivered()).toHaveLength(0);
    await shot(page, "C/unavailable-" + info.project.name);
    expect((await f.peer.delete(meetingApi + "/calendars/" + calendar)).status()).toBe(204);
    expect((await controlMeetings()).inferences - f.initial.inferences).toBe(0);
  } finally {
    await context.close();
    await f.close();
  }
});
