import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import type {
  HrAbsenceList,
  HrAbsencePolicy,
  HrMyAbsences,
} from "../../packages/contracts/src/hr/absence.ts";
import type { HrClockView, HrMyTime } from "../../packages/contracts/src/hr/time.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import {
  addDays,
  clockTag,
  ensureClockGroup,
  ensureClockPerson,
  ensureHrSetUp,
  ensureOtherPerson,
  findCardConversation,
  hrZone,
  lastWorkday,
  localDate,
  myAbsences,
  seedClosedDay,
  seedOpenDay,
  timeWeek,
  waitFor,
  weekStartOf,
} from "../support/hr-time";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { ADMIN } from "./env";

/**
 * HR time and absences end to end (Phase 07.20-18; D-02, D-21, D-28, D-29, D-33, D-34, D-37, PD-29; HRT-01, HRT-05,
 * HRT-06, HRT-07; ADR-0055) on the real API and web, at 1440 (desktop) and 390 (mobile), light and dark. Each project
 * has its own group "Time <tag>" (Mon–Fri, 8 h) and its own person, a fresh member per run (one HR record per member),
 * employed 2020-01-01 … 2030-12-31 so the 07.19 spec's 2031 pay runs never include them (PD-29). Fictional names only.
 * - Clock (D-02, D-34): a day left open two working days ago is seeded as the person's own tap (superuser, the
 *   isolated or CI database only). The person finds the clock just above their name (desktop rail) or at the top of
 *   the menu sheet (phone) with "You didn't clock out on …" and Fix it; Clock in → Pause opens the break menu (three
 *   types) Meal → On break → Resume; a second tab of the same person shows Working; the collapsed rail shows the dot
 *   and the time.
 * - Corrections (D-21): the manager's Time tab shows the open day as "Missing out"; the person follows Fix it, adds the
 *   17:30 clock-out with the reason "Forgot to clock out" and the day closes; the manager's grid then reads the hours
 *   and "Corrected", and the day sheet's History reads "Out: none → 17:30" with who, when, how and why.
 * - Time off (D-28, D-29): the manager sets the group's vacation allowance in Settings (22 days a year, all at once,
 *   nothing carried over, so the balance is exactly the year's allowance); the person asks for three days in March 2030
 *   with the server's live "3 working days · 19 left after this"; the request reaches the managers (Absences and the
 *   HR agent's card in their conversation), is approved from the panel, shows on the team calendar as Vacation and as
 *   Approved with "19 days left" for the person.
 * - Privacy (D-33, PD-27): the person's API reads of the team week (403), another person's day (404) and the managers'
 *   absence list (403) are refused.
 * A preset-A organization's HR agent also posts its daily digest and allowance questions in the managers'
 * conversation (07.20-15): nothing here asserts on any message there other than the time-off card, found by title.
 * Every reviewed screen passes axe in both themes, names every control, never scrolls sideways and keeps 44 px targets
 * on phones; the review screenshots are `0720-*-<390|1440>` (D-37). `afterAll` leaves HR set up and removes nothing.
 */
test.describe.configure({ mode: "serial" });

/** What the person types as the missing clock-out and why. */
const FIX_OUT = "17:30";
const FIX_REASON = "Forgot to clock out";
/** The vacation allowance the manager sets for the group (days a year). */
const ALLOWANCE_DAYS = 22;
/** The balance year the request falls in (inside the employment, before the 07.19 spec's 2031 pay runs). */
const LEAVE_YEAR = 2030;

let admin: APIRequestContext;
let person: APIRequestContext;
let personActor: Actor;
let mobile = false;
let tag: "1440" | "390" = "1440";
let zone = "UTC";
let groupId = "";
let groupName = "";
let personId = "";
let otherPersonId = "";
/** The day left open (two working days ago, person-local). */
let openDay = "";
/** The person's three days of vacation, Mon–Wed. */
let leaveFrom = "";
let leaveTo = "";
let absenceId = "";
const contexts: BrowserContext[] = [];

async function open(browser: Browser, user: Actor): Promise<Page> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  return page;
}

/** A toast `text` is on screen (within `timeout`). */
async function expectToast(page: Page, text: string, timeout = 15_000): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text }).first()).toBeVisible({
    timeout,
  });
}

/**
 * The screen's invariants: axe (no serious or critical finding) on `root` in light and dark, every control named, no
 * sideways scroll, and 44 px targets on phones under each of `touch` (default: `root`).
 */
async function pageChecks(
  page: Page,
  root: string,
  name: string,
  touch: readonly (string | Locator)[] = [root],
): Promise<void> {
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), `${name}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, name);
  for (const t of touch) await expectTouchTargets(page, t);
}

/** Where the clock lives: the desktop rail, or the phone's menu sheet (opened first). */
function clockRoot(): string {
  return mobile
    ? '[data-mobile-nav] [data-testid="hr-clock"]'
    : 'aside[aria-label="Workspace navigation"] [data-testid="hr-clock"]';
}

/** Opens the phone's menu sheet when needed and returns the clock (loaded from `GET /hr/clock`). */
async function openClock(page: Page): Promise<Locator> {
  if (mobile) {
    await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.locator("[data-mobile-nav]")).toBeVisible({ timeout: 15_000 });
  }
  const clock = page.locator(clockRoot());
  await expect(clock).toBeVisible({ timeout: 30_000 });
  return clock;
}

/**
 * The clock's checks. The touch targets are the action and details buttons; the "Fix it" link sits inside the banner's sentence, an
 * inline link WCAG 2.5.8 exempts from the target size.
 */
async function clockChecks(page: Page, clock: Locator, name: string): Promise<void> {
  await pageChecks(page, clockRoot(), name, [clock.getByTestId("hr-clock-primary").locator("xpath=..")]);
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const project = test.info().project.name;
  mobile = project === "mobile";
  tag = clockTag(project);
  const run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  await ensureHrSetUp(admin);
  zone = await hrZone(admin);
  const group = await ensureClockGroup(admin, tag);
  groupId = group.id;
  groupName = group.name;

  // A fresh member per run: one HR record per member, and a retry never inherits a clocked-in day or a request.
  personActor = mobile
    ? { name: "Teo Marin 390", email: `teo-${run}@ocw.test`, password: "teo-time-e2e-password-123" }
    : { name: "Nora Vidal 1440", email: `nora-${run}@ocw.test`, password: "nora-time-e2e-password-123" };
  const userId = await ensureMember(admin, personActor, "developer");
  person = await apiAs(personActor);
  personId = await ensureClockPerson(admin, personActor, userId, group);
  otherPersonId = await ensureOtherPerson(admin, `Iris Cole ${tag}`, group);

  // Two working days ago the person clocked in at 09:00 and never out; the working day before, a full 8 h day.
  openDay = lastWorkday(zone, 2);
  await seedClosedDay(personId, lastWorkday(zone, 3), "09:00", "17:00", zone);
  await seedOpenDay(personId, openDay, "09:00", zone);

  // Mon–Wed of a March 2030 week, one per project (desktop the 4th, mobile the 11th).
  leaveFrom = mobile ? "2030-03-11" : "2030-03-04";
  leaveTo = addDays(leaveFrom, 2);

  const clock = await waitFor<HrClockView, string>(
    person,
    "/hr/clock",
    (v) => (v.available ? v.unclosed?.date : undefined),
    "the person's clock is available and names the open day",
    30_000,
  );
  expect(clock, "the clock names the day left open").toBe(openDay);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const api of [person, admin]) await api?.dispose();
});

test("a person clocks in above their name, takes a meal break, and their other tab follows", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const page = await open(browser, personActor);

  // ---- The clock: above the user menu in the rail, at the top of the phone's menu sheet; the open day's banner
  const clock = await openClock(page);
  const box = await clock.boundingBox();
  expect(box, "the clock is laid out").not.toBeNull();
  if (mobile) {
    const sheet = await page.locator("[data-mobile-nav]").boundingBox();
    expect((box?.y ?? 0) - (sheet?.y ?? 0), "the clock sits at the top of the menu sheet").toBeLessThan(200);
  } else {
    const menu = await page
      .locator('aside[aria-label="Workspace navigation"]')
      .getByTestId("user-menu")
      .boundingBox();
    const gap = (menu?.y ?? 0) - ((box?.y ?? 0) + (box?.height ?? 0));
    expect(gap, "the clock sits just above the user menu").toBeGreaterThanOrEqual(-1);
    expect(gap, "the clock sits just above the user menu").toBeLessThan(40);
  }
  await expect(clock).toContainText("Not working", { timeout: 15_000 });
  await expect(clock).toContainText("You didn't clock out on", { timeout: 15_000 });
  await expect(clock.getByRole("link", { name: "Fix it" })).toHaveAttribute(
    "href",
    `/hr/me/time?fix=${openDay}`,
  );
  await expect(clock.getByTestId("hr-clock-primary")).toHaveText("Clock in");
  await clockChecks(page, clock, "clock unclosed");
  await captureReview(page, `0720-clock-unclosed-${tag}`);

  // ---- Clock in → Working with a timer; Pause with a break type (Meal) → On break; Resume → Working
  await clock.getByTestId("hr-clock-primary").click();
  await expect(clock.getByTestId("hr-clock-primary")).toHaveText("Pause", { timeout: 15_000 });
  await expect(clock).toContainText("Working");
  await expect(clock.getByRole("timer", { name: "Worked today" })).toBeVisible();
  const details = clock.getByTestId("hr-clock-details");
  await expect(details).toHaveText("End");
  await expect(page.getByTestId("hr-clock-out")).toBeHidden();
  await details.click();
  await expect(page.getByTestId("hr-clock-out")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hr-clock-out")).toBeHidden();
  await clock.getByTestId("hr-clock-primary").click();
  const breakType = page.getByRole("group", { name: "Start a break" });
  await expect(breakType.getByRole("menuitem"), "the organization's three break types").toHaveCount(3);
  await breakType.getByRole("menuitem", { name: "Meal", exact: true }).click();
  await expect(clock.getByTestId("hr-clock-primary")).toHaveText("Resume", { timeout: 15_000 });
  await expect(clock).toContainText("On break");
  await details.click();
  await expect(page.getByTestId("hr-clock-out")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hr-clock-out")).toBeHidden();
  await clock.getByTestId("hr-clock-primary").click();
  await expect(clock.getByTestId("hr-clock-primary")).toHaveText("Pause", { timeout: 15_000 });
  await expect(clock).toContainText("Working");
  const view = (await (await person.get("/api/v1/hr/clock")).json()) as HrClockView;
  expect(view, "the server's clock reads working").toMatchObject({ available: true, status: "working" });
  await clockChecks(page, clock, "clock working");
  await captureReview(page, `0720-clock-working-${tag}`);

  // ---- A second tab of the same person (the other device) shows the same state
  const second = await page.context().newPage();
  await second.goto(`${BASE_URL}/hr/me`);
  const secondClock = await openClock(second);
  await expect(secondClock.getByTestId("hr-clock-primary")).toHaveText("Pause", { timeout: 30_000 });
  await expect(secondClock).toContainText("Working");
  await second.close();

  // ---- Desktop: the collapsed rail keeps the clock icon and the worked time
  if (!mobile) {
    await page.locator('aside[aria-label="Workspace navigation"]').hover();
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    const collapsed = page.getByTestId("hr-clock-collapsed");
    await expect(collapsed).toBeVisible({ timeout: 15_000 });
    await expect(collapsed).toContainText(/\d+:\d{2}/);
    await expect(collapsed).toContainText("Clock");
    await expectNoSeriousA11y(page, '[data-testid="hr-clock-collapsed"]');
    await captureReview(page, `0720-clock-collapsed-${tag}`);
    await page.locator('aside[aria-label="Workspace navigation"]').hover();
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.locator(clockRoot())).toBeVisible({ timeout: 15_000 });
  }
});

test("the manager's Time tab shows the person's missing clock-out", async ({ browser }) => {
  test.setTimeout(180_000);
  const start = weekStartOf(openDay);
  const today = localDate(new Date(), zone);
  const week = await timeWeek(admin, start, groupId);
  const row = week.rows.find((r) => r.personId === personId);
  expect(row?.cells.find((c) => c.date === openDay)?.state, "the open day is a missing clock-out").toBe(
    "missing_out",
  );

  // ---- The week of the open day, the group's people only: "Missing out" (and today "Working now", same week)
  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/hr/time?start=${start}&group=${groupId}`);
  await expect(page.getByTestId("hr-tab-time")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("hr-time-week-grid")).toBeVisible({ timeout: 30_000 });
  const openCell = page.getByTestId(`hr-week-cell-${personId}-${openDay}`);
  await expect(openCell).toHaveAttribute("aria-label", /missing clock-out/, { timeout: 30_000 });
  await expect(openCell).toContainText("Missing out");
  if (weekStartOf(today) === start) {
    const todayCell = page.getByTestId(`hr-week-cell-${personId}-${today}`);
    await expect(todayCell).toHaveAttribute("aria-label", /working now/, { timeout: 15_000 });
    await expect(todayCell).toContainText("Working now");
  }
  await openCell.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-time-week-grid"]', "hr time week");
  await captureReview(page, `0720-time-week-${tag}`);
});

test("the person follows Fix it, adds the clock-out with a reason and the day closes", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // ---- From the clock's banner to My time's "Fix a day" for that date
  const page = await open(browser, personActor);
  const clock = await openClock(page);
  await clock.getByRole("link", { name: "Fix it" }).click();
  await expect(page).toHaveURL(/\/hr\/me\/time/, { timeout: 30_000 });
  if (mobile) await expect(page.locator("[data-mobile-nav]")).toBeHidden({ timeout: 15_000 });
  const dialog = page.getByTestId("hr-correct-dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });

  // ---- The 17:30 clock-out, the live before → after line, and the required reason
  const out = dialog.getByLabel("Add clock-out", { exact: true });
  await expect(out).toBeVisible({ timeout: 30_000 });
  await out.fill(FIX_OUT);
  await expect(dialog.getByTestId("hr-correct-preview")).toContainText(`Out: none → ${FIX_OUT}`, {
    timeout: 15_000,
  });
  await dialog.getByLabel("Why?", { exact: true }).fill(FIX_REASON);
  await expect(dialog.getByTestId("hr-correct-notice")).toContainText("This applies as soon as you send it");
  await expect(dialog.getByTestId("hr-correct-submit")).toBeEnabled();
  await pageChecks(page, '[data-testid="hr-correct-dialog"]', "fix a day", [
    '[data-testid="hr-correct-form"]',
  ]);
  await captureReview(page, `0720-fix-day-${tag}`);
  await dialog.getByTestId("hr-correct-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  // ---- My time: the day is closed (no Fix left for it), as the server says
  await waitFor<HrMyTime, true>(
    person,
    "/hr/time/mine",
    (t) => (t.unclosed.includes(openDay) ? undefined : true),
    "the fixed day is no longer unclosed",
    30_000,
  );
  await expect(page.getByTestId("hr-my-time")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId(`hr-time-fix-${openDay}`)).toHaveCount(0, { timeout: 30_000 });
  await pageChecks(page, '[data-testid="hr-my-time"]', "my time");
  await captureReview(page, `0720-my-time-${tag}`);
});

test("the manager's grid reads Corrected and the day's History says who, when, how and why", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/hr/time?start=${weekStartOf(openDay)}&group=${groupId}`);
  const cell = page.getByTestId(`hr-week-cell-${personId}-${openDay}`);
  await expect(cell).toHaveAttribute("aria-label", /8 h 30 min.*corrected/, { timeout: 30_000 });
  await expect(cell).toContainText("Corrected");
  await expect(cell).toContainText("8 h 30 min");
  await cell.scrollIntoViewIfNeeded();
  await cell.click();
  const sheet = page.getByTestId("hr-day-sheet");
  await expect(sheet).toBeVisible({ timeout: 30_000 });
  await sheet.getByRole("tab", { name: /History/ }).click();
  const history = sheet.getByTestId("hr-day-history");
  await expect(history).toContainText(`Out: none → ${FIX_OUT}`, { timeout: 30_000 });
  await expect(history).toContainText(personActor.name);
  await expect(history).toContainText("from the panel");
  await expect(history).toContainText(FIX_REASON);
  await pageChecks(page, '[data-testid="hr-day-sheet"]', "day history");
  await captureReview(page, `0720-day-history-${tag}`);

  // ---- Privacy (D-33, PD-27): the team week is managers only; another person's day is not found
  expect((await person.get("/api/v1/hr/time/week")).status(), "a member may not read the team week").toBe(
    403,
  );
  expect(
    (await person.get(`/api/v1/hr/time/day?personId=${otherPersonId}&date=${openDay}`)).status(),
    "another person's day is hidden",
  ).toBe(404);
});

test("the manager sets the group's vacation allowance in Settings", async ({ browser }) => {
  test.setTimeout(180_000);
  // ---- Settings › Time off: 22 days a year, all at once, nothing carried over (the balance is the year's allowance)
  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/hr/settings`);
  const policies = page.getByTestId("hr-absence-policies");
  await expect(policies).toBeVisible({ timeout: 60_000 });
  const row = policies
    .locator('section[aria-labelledby="hr-type-vacation"]')
    .getByTestId("hr-policy-row")
    .filter({ hasText: groupName });
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await row.getByRole("button", { name: new RegExp(`(Set|Edit) Vacation for ${groupName}`) }).click();
  const form = row.getByTestId("hr-policy-form");
  await expect(form).toBeVisible({ timeout: 15_000 });
  await form.locator("#hr-policy-days").fill(String(ALLOWANCE_DAYS));
  await form.locator("#hr-policy-accrual").selectOption("upfront");
  await form.locator("#hr-policy-carry").fill("0");
  await form.getByTestId("hr-policy-save").click();
  await expectToast(page, "Policy saved");
  await expect(form).toHaveCount(0, { timeout: 15_000 });
  await expect(row).toContainText(`${ALLOWANCE_DAYS} days a year`, { timeout: 15_000 });
  await expect(row).toContainText("given all at once");
  await expect(row).toContainText("nothing carried over");
  const saved = ((await (await admin.get("/api/v1/hr/absence-policies")).json()) as HrAbsencePolicy[]).find(
    (p) => p.typeKey === "vacation" && p.groupId === groupId,
  );
  expect(saved, "the group's own vacation policy").toMatchObject({
    daysPerYearHalves: ALLOWANCE_DAYS * 2,
    accrual: "upfront",
    carryOverCapHalves: 0,
  });
  await row.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-absence-policies"]', "time off settings");
  await captureReview(page, `0720-time-settings-${tag}`);
});

test("the person requests three days with the server's live summary", async ({ browser }) => {
  test.setTimeout(180_000);
  // ---- My time off reads "Vacation · 22 days left"; Request time off sums the range on the server
  const page = await open(browser, personActor);
  await page.goto(`${BASE_URL}/hr/me/time-off`);
  const balance = page.getByTestId("hr-balance-vacation");
  await expect(balance).toContainText("Vacation", { timeout: 30_000 });
  await expect(balance).toContainText(`${ALLOWANCE_DAYS} days left`, { timeout: 30_000 });
  await page.getByTestId("hr-time-off-request").click();
  const dialog = page.getByTestId("hr-time-off-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByLabel("Type", { exact: true }).selectOption("vacation");
  await dialog.getByLabel("First day", { exact: true }).fill(leaveFrom);
  await dialog.getByLabel("Last day", { exact: true }).fill(leaveTo);
  await expect(dialog.getByTestId("hr-time-off-summary")).toHaveText(
    `3 working days · ${ALLOWANCE_DAYS - 3} left after this`,
    { timeout: 30_000 },
  );
  await expect(dialog.getByTestId("hr-time-off-submit")).toBeEnabled();
  await pageChecks(page, '[data-testid="hr-time-off-dialog"]', "request time off", [
    '[data-testid="hr-time-off-form"]',
  ]);
  await captureReview(page, `0720-time-off-request-${tag}`);
  await dialog.getByTestId("hr-time-off-submit").click();
  await expectToast(page, "Time off requested");
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
  const requested = (await myAbsences(person, LEAVE_YEAR)).absences.find(
    (a) => a.from === leaveFrom && a.to === leaveTo,
  );
  expect(requested, "the request, as the person's own").toMatchObject({
    typeKey: "vacation",
    status: "requested",
  });
  absenceId = requested?.id ?? "";
});

test("the request reaches the managers, is approved from the panel and shows on the team calendar", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  expect(absenceId, "the person's request").not.toBe("");
  // ---- Absences: the request's review is ready (bounded), focused, with Approve and Reject
  await waitFor<HrAbsenceList, string>(
    admin,
    "/hr/absences",
    (list) => list.find((a) => a.id === absenceId)?.approvalId ?? undefined,
    "the time-off request's review is open",
    60_000,
  );
  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/hr/absences?absence=${absenceId}`);
  await expect(page.getByTestId("hr-tab-absences")).toBeVisible({ timeout: 30_000 });
  const item = page.locator(`#hr-absence-${absenceId}`);
  await expect(item).toBeVisible({ timeout: 30_000 });
  await expect(item).toHaveAttribute("data-focused", "true");
  await expect(item).toContainText(personActor.name);
  await expect(item).toContainText("Vacation");
  await expect(item).toContainText("3 working days");
  await expect(item).toContainText("Balance after:");
  const approve = item.getByRole("button", { name: `Approve time off for ${personActor.name}` });
  await expect(approve).toBeEnabled({ timeout: 30_000 });
  await item.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-absences"]', "absences", [`#hr-absence-${absenceId}`]);
  await captureReview(page, `0720-absences-${tag}`);

  // ---- The HR agent's time-off card in the managers' conversation (found by its title; other posts ignored)
  const where = await findCardConversation(admin, `Time off · ${personActor.name}`);
  await page.goto(`${BASE_URL}/chat/dm/${where.conversationId}`);
  const cardSelector = `[data-message-id="${where.messageId}"] [data-testid="agent-card"]`;
  const card = page.locator(cardSelector).first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(personActor.name, { timeout: 15_000 });
  await card.scrollIntoViewIfNeeded();
  await pageChecks(page, cardSelector, "time-off card", [card]);
  await captureReview(page, `0720-absence-card-${tag}`);

  // ---- Approve from the panel → approved for the person
  await page.goto(`${BASE_URL}/hr/absences?absence=${absenceId}`);
  const again = page
    .locator(`#hr-absence-${absenceId}`)
    .getByRole("button", { name: `Approve time off for ${personActor.name}` });
  await expect(again).toBeEnabled({ timeout: 30_000 });
  await again.click();
  await waitFor<HrMyAbsences, true>(
    person,
    `/hr/absences/mine?year=${LEAVE_YEAR}`,
    (m) => (m.absences.find((a) => a.id === absenceId)?.status === "approved" ? true : undefined),
    "the time off is approved",
    30_000,
  );

  // ---- The team calendar of March 2030 for the group: the three days read Vacation (approved, solid)
  await page.goto(`${BASE_URL}/hr/absences?month=${LEAVE_YEAR}-03&group=${groupId}`);
  const calendar = page.getByTestId("hr-team-calendar");
  await expect(calendar).toBeVisible({ timeout: 30_000 });
  const row = calendar
    .getByTestId("hr-team-calendar-row")
    .filter({ hasText: personActor.name })
    .filter({ has: page.locator(`td[data-day="${leaveFrom}"][data-status="approved"]`) })
    .first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  for (const day of [leaveFrom, addDays(leaveFrom, 1), leaveTo]) {
    const cell = row.locator(`td[data-day="${day}"]`);
    await expect(cell).toHaveAttribute("data-status", "approved");
    await expect(cell).toContainText("Vacation");
  }
  await calendar.scrollIntoViewIfNeeded();
  await row.locator(`td[data-day="${leaveFrom}"]`).scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-team-calendar"]', "team calendar");
  await captureReview(page, `0720-team-calendar-${tag}`);
});

test("the person reads Approved and 19 days left, and never the managers' list", async ({ browser }) => {
  test.setTimeout(180_000);
  const after = await myAbsences(person, LEAVE_YEAR);
  expect(
    after.balances.find((b) => b.typeKey === "vacation"),
    "the 2030 vacation balance",
  ).toMatchObject({ set: true, remainingHalves: (ALLOWANCE_DAYS - 3) * 2 });

  // ---- My time off, stepped to 2030 with the year buttons: Approved and "19 days left"
  const current = (await (await person.get("/api/v1/hr/absences/mine")).json()) as HrMyAbsences;
  const page = await open(browser, personActor);
  await page.goto(`${BASE_URL}/hr/me/time-off`);
  const years = page.getByRole("group", { name: "Balance year" });
  await expect(years).toContainText(String(current.year), { timeout: 30_000 });
  const dir = LEAVE_YEAR > current.year ? 1 : -1;
  for (let y = current.year; y !== LEAVE_YEAR; y += dir) {
    await page.getByRole("button", { name: dir > 0 ? "Next year" : "Previous year" }).click();
    await expect(years).toContainText(String(y + dir), { timeout: 30_000 });
  }
  await expect(page.getByTestId("hr-balance-vacation")).toContainText(`${ALLOWANCE_DAYS - 3} days left`, {
    timeout: 30_000,
  });
  const leave = page.getByTestId("hr-time-off-row").filter({ hasText: "Approved" });
  await expect(leave).toHaveCount(1, { timeout: 30_000 });
  await expect(leave).toContainText("3 working days");
  await pageChecks(page, '[data-testid="hr-my-time-off"]', "my time off");
  await captureReview(page, `0720-my-time-off-${tag}`);

  // ---- Privacy (D-33, PD-27): the managers' list of requests is refused to the person
  expect((await person.get("/api/v1/hr/absences")).status(), "a member may not list time off").toBe(403);
});
