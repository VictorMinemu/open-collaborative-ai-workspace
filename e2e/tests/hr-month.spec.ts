import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import {
  addHrTerms,
  agentDm,
  createHrPerson,
  endHrPerson,
  findHrCardConversation,
  hrAccess,
  hrCardOf,
  hrCardSelector,
  hrGroup,
  hrMonths,
  hrPeriod,
  hrPersonOf,
  hrRoute,
  hrRow,
  periodDays,
  periodLabel,
  putHrDays,
  setFakeFxRate,
  waitHrCard,
  waitMonthStatus,
} from "../support/hr";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { ADMIN } from "./env";

/**
 * The HR month end to end (Phase 07.19-20; D-05, D-09, D-11, PD-21; HRC-06, HRC-07, HRC-09, HRC-10; ADR-0054) on the
 * real API and web, at 1440 (desktop) and 390 (mobile), light and dark. FX comes from the fake Airwallex source the
 * fake model server mounts under /fx/ (`OCW_HR_FX_AIRWALLEX_URL`, test-only). Each project pays a period of its own
 * (`hrPeriod`: 2031-01 on desktop, 2031-02 on mobile), with people employed only inside it. Fictional names and amounts.
 * - The admin (an HR manager) sets HR up in Settings with preset A when it is not yet, names Pat the Provider route's
 *   payer and Ivo its intermediary and themselves the payer of Spain direct (route dialogs); in People adds Lena (a
 *   member, LatAm, 1,240.00 USD a month; Add person with first terms); Marta (no account, Spain, 70.00 EUR a day, 20
 *   days) is entered through the API as the HR agent's confirmed proposals would be.
 * - Month: Build → In review (KPI strip, the Provider route's EUR funding); exactly ONE `hr` card for the period with
 *   Confirm month reaches the managers' conversation with the HR agent; Confirm month from the panel's dialog → Confirmed.
 * - The `hr.notify` jobs tell Pat in his DM with the HR agent "Please send … EUR to Ivo"; Pat presses Sent on the card;
 *   Ivo's card then lists the funding and the payouts apart; in My payouts Ivo marks the funding received and Lena paid,
 *   and the admin marks Marta paid. The month reads Paid, each route "1 of 1 paid", 2 of 2 payouts in all.
 * - Lena, signed in, reads her terms and the payment in My HR, and the API refuses her everyone's list (403) and
 *   Marta's record (404).
 * Every reviewed screen passes axe in both themes, names every control, never scrolls sideways and keeps 44 px targets
 * on phones; the review screenshots are `0719-hr-*-<390|1440>`. `afterAll` puts the fake FX back and leaves HR set up.
 */
test.describe.configure({ mode: "serial" });

const PAT: Actor = { name: "Pat Quinn", email: "pat-hr@ocw.test", password: "pat-hr-e2e-password-123" };
const IVO: Actor = { name: "Ivo Brandt", email: "ivo-hr@ocw.test", password: "ivo-hr-e2e-password-123" };
/** The fake Airwallex rate (1 EUR = 1.087015 USD), also the fake's default. */
const FX_RATE = 1.087015;

let admin: APIRequestContext;
let pat: APIRequestContext;
let ivo: APIRequestContext;
let lena: APIRequestContext;
let mobile = false;
let tag = "";
let period = "";
let label = "";
let lenaActor: Actor;
let martaName = "";
let adminId = "";
let patId = "";
let ivoId = "";
let lenaId = "";
let lenaPersonId = "";
let martaPersonId = "";
let agentId = "";
let providerId = "";
let spainId = "";
const contexts: BrowserContext[] = [];

async function open(browser: Browser, user: Actor): Promise<Page> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  return page;
}

/** A toast `text` is on screen. */
async function expectToast(page: Page, text: string): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text }).first()).toBeVisible({
    timeout: 15_000,
  });
}

/** Waits until no toast is left (the pointer leaves the toaster first, or its timers stay paused). */
async function waitOutToasts(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
}

/**
 * The screen's invariants: axe (no serious or critical finding) on `root` in light and dark, every control named, no
 * sideways scroll, and 44 px targets on phones under each of `touch` (default: `root`).
 */
async function pageChecks(
  page: Page,
  root: string,
  name: string,
  touch: readonly string[] = [root],
): Promise<void> {
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), `${name}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, name);
  for (const t of touch) await expectTouchTargets(page, t);
}

/** The step the stepper marks current ("Draft", "In review", "Confirmed" or "Paid"). */
const currentStep = (page: Page) => page.getByTestId("hr-month-stepper").locator('[aria-current="step"]');

/** Edits one pay route's operators through its dialog (an unchanged route closes without a request). */
async function editRoute(
  page: Page,
  name: string,
  operators: { payer: string; intermediary?: string },
): Promise<void> {
  await waitOutToasts(page);
  await page
    .getByRole("button", { name: `Edit ${name}`, exact: true })
    .filter({ visible: true })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: "Edit route" });
  await expect(dialog).toBeVisible();
  const payer = dialog.locator("#hr-route-payer");
  await expect(payer.locator(`option[value="${operators.payer}"]`)).toHaveCount(1, { timeout: 15_000 });
  await payer.selectOption(operators.payer);
  if (operators.intermediary) {
    const relay = dialog.locator("#hr-route-intermediary");
    await expect(relay.locator(`option[value="${operators.intermediary}"]`)).toHaveCount(1);
    await relay.selectOption(operators.intermediary);
  }
  await dialog.getByRole("button", { name: "Save route" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const project = test.info().project.name;
  mobile = project === "mobile";
  tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  adminId = await userIdOf(admin);
  // Pat and Ivo operate the Provider route for both projects; Lena is this run's own member (one HR record per member).
  lenaActor = {
    name: `Lena Ortiz ${tag}`,
    email: `lena-${run}@ocw.test`,
    password: "lena-hr-e2e-password-123",
  };
  martaName = `Marta Vidal ${tag}`;
  patId = await ensureMember(admin, PAT, "developer");
  ivoId = await ensureMember(admin, IVO, "developer");
  lenaId = await ensureMember(admin, lenaActor, "developer");
  pat = await apiAs(PAT);
  ivo = await apiAs(IVO);
  lena = await apiAs(lenaActor);
  const taken = (await hrAccess(admin)).setUp ? (await hrMonths(admin)).map((m) => m.period) : [];
  period = hrPeriod(project, taken);
  label = periodLabel(period);
  await setFakeFxRate(FX_RATE);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  await setFakeFxRate(FX_RATE).catch(() => undefined);
  for (const api of [lena, ivo, pat, admin]) await api?.dispose();
});

test("the manager sets HR up with preset A, names the operators and adds the people", async ({ browser }) => {
  test.setTimeout(240_000);
  const page = await open(browser, ADMIN);
  const { first, last } = periodDays(period);

  // ---- Settings: Set up HR with preset A (only when this stack has no HR yet), then the route operators
  await page.goto(`${BASE_URL}/hr/settings`);
  const setup = page.getByTestId("hr-setup");
  const settings = page.getByTestId("hr-settings");
  await expect(setup.or(settings)).toBeVisible({ timeout: 30_000 });
  if (await setup.isVisible()) {
    await expect(page.getByTestId("hr-setup-preset")).toBeChecked();
    await pageChecks(page, '[data-testid="hr-setup"]', "hr setup");
    await page.getByTestId("hr-setup-submit").click();
    await expectToast(page, "HR is set up");
  }
  await expect(settings).toBeVisible({ timeout: 30_000 });
  const access = await hrAccess(admin);
  expect(access, "HR is set up and the admin manages it").toMatchObject({ setUp: true, manager: true });
  agentId = access.agentId ?? "";
  expect(agentId, "the HR agent exists").not.toBe("");
  await expect(page.getByTestId("hr-agent-line")).toContainText("HR agent");
  providerId = (await hrRoute(admin, "Provider")).id;
  spainId = (await hrRoute(admin, "Spain direct")).id;

  await editRoute(page, "Provider", { payer: patId, intermediary: ivoId });
  await editRoute(page, "Spain direct", { payer: adminId });
  expect(await hrRoute(admin, "Provider")).toMatchObject({ payerUserId: patId, intermediaryUserId: ivoId });
  expect((await hrRoute(admin, "Spain direct")).payerUserId).toBe(adminId);
  const routes = page.getByTestId("hr-routes");
  await expect(routes).toContainText(PAT.name);
  await expect(routes).toContainText(IVO.name);
  await waitOutToasts(page);
  await pageChecks(page, '[data-testid="hr-settings"]', "hr settings", [
    '[data-testid="hr-routes"]',
    '[data-testid="hr-groups"]',
  ]);
  await routes.scrollIntoViewIfNeeded();
  await captureReview(page, `0719-hr-settings-${tag}`);

  // ---- People: Add person (a member, LatAm, first terms 1,240.00 USD a month), employed in this period only
  const latam = await hrGroup(admin, "LatAm");
  const spain = await hrGroup(admin, "Spain");
  await page.goto(`${BASE_URL}/hr/people`);
  await expect(page.getByTestId("hr-people")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Add person" }).filter({ visible: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add person" });
  await expect(dialog).toBeVisible();
  await dialog.locator("#hr-person-name").fill(lenaActor.name);
  await dialog.locator("#hr-person-has-account").check();
  const member = dialog.locator("#hr-person-member");
  await expect(member.locator(`option[value="${lenaId}"]`)).toHaveCount(1, { timeout: 15_000 });
  await member.selectOption(lenaId);
  await dialog.locator("#hr-person-start").fill(first);
  await dialog.locator(`#hr-person-group-${latam.id}`).check();
  await dialog.locator("#hr-person-add-terms").check();
  // In force since before today, so My HR shows them now; the month pays only the days she is employed.
  await dialog.locator("#hr-terms-from").fill("2026-01-01");
  await dialog.locator("#hr-terms-basis").selectOption("monthly");
  await dialog.locator("#hr-terms-currency").selectOption("USD");
  await dialog.locator("#hr-terms-amount").fill("1240.00");
  await dialog.getByRole("button", { name: "Add person", exact: true }).click();
  await expectToast(page, `${lenaActor.name} added`);
  await expect(dialog).toHaveCount(0);
  const lenaPerson = await hrPersonOf(admin, lenaId);
  expect(lenaPerson, "Lena's record, linked to her account").toBeTruthy();
  lenaPersonId = lenaPerson?.id ?? "";
  expect(lenaPerson?.currentTerms).toMatchObject({ basis: "monthly", amountMinor: 124_000, currency: "USD" });
  await endHrPerson(admin, lenaPersonId, last);

  // Marta has no account: entered as the HR agent's confirmed proposals would enter her (person, terms, inputs).
  martaPersonId = (await createHrPerson(admin, { displayName: martaName, groupId: spain.id, first, last }))
    .id;
  await addHrTerms(admin, martaPersonId, {
    effectiveFrom: first,
    basis: "daily",
    amountMinor: 7_000,
    currency: "EUR",
  });
  await putHrDays(admin, martaPersonId, period, "20");

  await page.reload();
  const people = page.getByTestId("hr-people");
  await expect(people).toContainText(lenaActor.name, { timeout: 30_000 });
  await expect(people).toContainText(martaName);
  await waitOutToasts(page);
  await pageChecks(page, '[data-testid="hr-people"]', "hr people");
  await captureReview(page, `0719-hr-people-${tag}`);

  // ---- Lena's page: her record and terms
  await page.goto(`${BASE_URL}/hr/people/${lenaPersonId}`);
  const person = page.getByTestId("hr-person");
  await expect(person).toBeVisible({ timeout: 30_000 });
  await expect(person).toContainText(lenaActor.name);
  await expect(person).toContainText("1,240.00 USD");
  await pageChecks(page, '[data-testid="hr-person"]', "hr person");
  await captureReview(page, `0719-hr-person-${tag}`);
});

test("the manager builds the month, sees one card with Confirm month and confirms it from the panel", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const page = await open(browser, ADMIN);

  // ---- Month: Build → In review, the KPI strip and the Provider route's funding
  await page.goto(`${BASE_URL}/hr/month?period=${period}`);
  const empty = page.getByTestId("hr-month-empty");
  await expect(empty).toBeVisible({ timeout: 30_000 });
  await empty.getByRole("button", { name: `Build ${label}` }).click();
  await expect(currentStep(page)).toContainText("In review", { timeout: 90_000 });
  const view = await waitMonthStatus(admin, period, "proposed");
  expect(view.headcount, "only this run's two people are employed in the period").toBe(2);
  const provider = view.routes.find((r) => r.routeId === providerId);
  expect(provider?.fundingStatus, "the Provider funding has its Airwallex rate").toBe("ok");
  expect(provider?.funding?.currency).toBe("EUR");

  const kpis = page.getByTestId("hr-month-kpis");
  await expect(kpis).toContainText(label);
  await expect(kpis).toContainText("2 people");
  await expect(kpis).toContainText("1,240.00 USD");
  await expect(kpis).toContainText("1,400.00 EUR");
  await expect(kpis).toContainText("Funding");
  const providerTable = page.getByTestId(`hr-month-route-${providerId}`);
  await expect(providerTable).toContainText(lenaActor.name);
  await expect(providerTable).toContainText("1,240.00 USD");
  await expect(providerTable).toContainText("EUR");
  const spainTable = page.getByTestId(`hr-month-route-${spainId}`);
  await expect(spainTable).toContainText(martaName);
  await expect(spainTable).toContainText("1,400.00 EUR");
  const footer = page.getByTestId("hr-month-footer");
  await expect(footer.locator('[data-primary="true"]')).toHaveText("Confirm month");
  await pageChecks(page, '[data-testid="hr-month-run"]', "hr month");
  await captureReview(page, `0719-hr-month-${tag}`);

  // ---- The managers' conversation with the HR agent holds exactly one card for the period, with Confirm month
  const title = `Pay run · ${label}`;
  const where = await findHrCardConversation(admin, title);
  await page.goto(`${BASE_URL}/chat/dm/${where.conversationId}`);
  const card = hrCardOf(page, where.messageId);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(
    page.locator('[data-testid="agent-card"][data-kind="hr"]').filter({ hasText: title }),
  ).toHaveCount(1);
  await expect(card.getByTestId("agent-card-approve")).toContainText("Confirm month");
  await card.scrollIntoViewIfNeeded();
  await pageChecks(page, hrCardSelector(where.messageId), "hr month card", [hrCardSelector(where.messageId)]);
  await captureReview(page, `0719-hr-month-card-${tag}`);

  // ---- Back on Month: Confirm month through the dialog → Confirmed
  await page.goto(`${BASE_URL}/hr/month?period=${period}`);
  await expect(currentStep(page)).toContainText("In review", { timeout: 30_000 });
  await page.getByTestId("hr-month-footer").getByRole("button", { name: "Confirm month" }).click();
  const confirm = page.getByTestId("hr-confirm-month-dialog");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(`Confirm ${label}?`);
  await expect(confirm).toContainText("2 people");
  await pageChecks(page, '[data-testid="hr-confirm-month-dialog"]', "hr confirm month");
  await captureReview(page, `0719-hr-confirm-${tag}`);
  await confirm.getByRole("button", { name: "Confirm month" }).click();
  await expect(confirm).toHaveCount(0, { timeout: 15_000 });
  await expect(currentStep(page)).toContainText("Confirmed", { timeout: 30_000 });
  await waitMonthStatus(admin, period, "confirmed");
  await expect(page.getByTestId(`hr-progress-route-${providerId}`)).toBeVisible({ timeout: 30_000 });

  // ---- hr.notify: Pat, the Provider payer, is told in his DM with the HR agent what to send, with a Sent button
  const patDm = await agentDm(pat, agentId);
  const fundingCard = await waitHrCard(pat, patDm, `Funding to send · Provider · ${label}`);
  const patPage = await open(browser, PAT);
  await patPage.goto(`${BASE_URL}/chat/dm/${patDm}`);
  const patCard = hrCardOf(patPage, fundingCard);
  await expect(patCard).toBeVisible({ timeout: 30_000 });
  await expect(patCard.getByTestId("hr-card-summary")).toContainText(
    new RegExp(`Please send [\\d,]+\\.\\d{2} EUR to ${IVO.name} for the ${label} pay run`),
  );
  await expect(hrRow(patCard, "funding_send").getByTestId("hr-mark")).toHaveText("Sent");
  await patCard.scrollIntoViewIfNeeded();
  await pageChecks(patPage, hrCardSelector(fundingCard), "hr funding card", [hrCardSelector(fundingCard)]);
  await captureReview(patPage, `0719-hr-funding-card-${tag}`);
});
