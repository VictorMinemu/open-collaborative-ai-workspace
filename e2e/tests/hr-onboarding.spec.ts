import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import type { HrProfileView } from "../../packages/contracts/src/hr/profile.ts";
import type { HrMe, HrMonthProgress, HrOnboardingView } from "../../packages/contracts/src/hr/schemas.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { cellToken } from "../support/cell-token";
import { FakeCellPlugin, type MentionPayload, type SimulatedCall } from "../support/fake-cell-plugin";
import { agentDm, hrAccess, hrCardOf, hrCardSelector, periodLabel, waitHrCard } from "../support/hr";
import {
  addMonthlyTerms,
  buildAndConfirm,
  createExternal,
  enqueueTimeTick,
  ensureDirectRoute,
  ensureOnboardingGroup,
  eur,
  findMessage,
  freePeriod,
  type Hire,
  hireCalls,
  hireOf,
  type hrPeople,
  hrSettings,
  markPayoutPaid,
  messagesIn,
  onboardingOf,
  onboardTag,
  patchHrSettings,
  periodBounds,
  profileCalls,
  profileValues,
  retireEarlierHires,
  searchMessages,
} from "../support/hr-onboarding";
import { ensureHrSetUp, hrZone, localDate, waitFor } from "../support/hr-time";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { ADMIN, API_URL } from "./env";

/**
 * HR onboarding and agenda end to end (Phase 07.21-17; D-01, D-03, D-04, D-05, D-20, D-22, D-26, D-30, PD-15; HRO-01 …
 * HRO-05; ADR-0056) on the real API and web, at 1440 (desktop) and 390 (mobile), light and dark. The HR agent's model is
 * the fake cell: a message carrying `[[hire]]` or `[[profile]]` makes it call `ocw_hr_propose` / `ocw_hr_profile`
 * exactly as the real plugin would; everything else (the cards, the invitation, the welcome, the notices, the chase, the
 * receipts, the import and the export) is the server's own. Each project has its own group "Onboarding <tag>", routes
 * "Pay <tag>" and "Chase <tag>", a fresh hire per run (one invitation per address) and pay months of its own (PD-15):
 * receipts and export in 2032 (desktop) / 2033 (mobile), the chase on a past month of 2017 / 2016, imported history in
 * 2019 / 2018 from the fixture's own sheets per project. Fictional names, emails and amounts only.
 * - Hire (D-01, D-20): ADMIN tells the HR agent in their DM; the hire card (Email, "Invitation: yes") → Confirm; the
 *   person page reads "Invited · until …" with Copy link.
 * - Sign-up and welcome (D-01, D-22): a fresh browser opens the link, signs up, and finds the HR agent's welcome listing
 *   the fields and My HR › Profile; the hire answers "[[profile]]", confirms the summary card, ADMIN's managers'
 *   conversation reads "<name>'s profile is complete." and My HR › Profile reads Complete.
 * - Receipts (D-04): a paid payout asks "Did you receive … for …?" in the hire's DM; Yes → My HR "Received on …" and the
 *   Month's "Received 1 of 1"; the month downloads as `hr-<period>.xlsx` (a zip).
 * - Chase (D-03): with the organization's chase time at 00:00 (restored in `afterAll`) and a route whose chase day is
 *   today, one enqueued `hr.time_tick` reminds ADMIN alone, in their DM, of the unmarked payout; no channel gets it.
 * - Import (D-05, D-25): People › Import from Excel: upload, match the columns, choose names, the preview with "The HR
 *   agent says", Confirm → "Imported." and a closed imported month; ADMIN's DM with the HR agent holds the explanation.
 * - Privacy (HRO-05): the hire's API reads of another person's profile, of import templates and of an export are
 *   refused.
 * A preset-A organization's HR agent also posts daily digests and allowance questions in the managers' conversation
 * (07.20-15): nothing here asserts on any message there other than the ones it looks up by their own words.
 * Every reviewed screen passes axe in both themes, names every control, never scrolls sideways and keeps 44 px targets
 * on phones; the review screenshots are `0721-*-<390|1440>`.
 */
test.describe.configure({ mode: "serial" });

/** The hire's monthly pay on "Pay <tag>" (fictional). */
const HIRE_PAY_MINOR = 120_000;
/** The external person's monthly pay on "Chase <tag>" (fictional). */
const CHASE_PAY_MINOR = 100_000;
const FIXTURE = join(import.meta.dirname, "..", "support", "fixtures", "hr-history.xlsx");

let admin: APIRequestContext;
let hireApi: APIRequestContext;
let mobile = false;
let tag: "1440" | "390" = "1440";
let hire: Hire;
let hireActor: Actor;
let adminId = "";
let agentId = "";
let adminDmId = "";
let groupId = "";
let groupName = "";
let payRouteId = "";
let earlierHires: string[] = [];
let personId = "";
let hireDmId = "";
let kaiId = "";
/** The organization's chase time before this spec changed it (restored in `afterAll`), or null when untouched. */
let savedChaseTime: string | null = null;
let cell: FakeCellPlugin;
/** The calls the fake HR agent makes for a message carrying `[[hire]]` / `[[profile]]`. */
let scripted: { hire: SimulatedCall[]; profile: SimulatedCall[] } = { hire: [], profile: [] };
const contexts: BrowserContext[] = [];

async function open(browser: Browser, user: Actor): Promise<Page> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  return page;
}

/** A signed-out browser context sized like the project (the invitee's own browser). */
async function openSignedOut(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  contexts.push(context);
  return context.newPage();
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

/** Types `text` in the conversation's composer and sends it. */
async function say(page: Page, text: string): Promise<void> {
  const box = page.getByTestId("composer");
  await expect(box).toBeVisible({ timeout: 30_000 });
  await box.click();
  await box.fill(text);
  await box.press("Enter");
}

/** Confirms an `hr` card from the chat (its approve button, then the dialog's). */
async function confirmCard(page: Page, card: Locator, label: string): Promise<void> {
  await expect(card.getByTestId("agent-card-approve")).toContainText(label, { timeout: 30_000 });
  await card.getByTestId("agent-card-approve").click();
  const dialog = page.getByTestId("agent-card-confirm");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByTestId("agent-card-confirm-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
}

/** One agent message of a conversation, by id, scrolled into view. */
async function agentMessage(page: Page, messageId: string, text: string): Promise<string> {
  const selector = `[data-message-id="${messageId}"]`;
  const message = page.locator(selector).first();
  await expect(message).toBeVisible({ timeout: 30_000 });
  await expect(message).toContainText(text, { timeout: 15_000 });
  await message.scrollIntoViewIfNeeded();
  return selector;
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  expect(cellToken(), "OCW_CELL_TOKEN is configured").not.toBe("");
  const project = test.info().project.name;
  mobile = project === "mobile";
  tag = onboardTag(project);
  hire = hireOf(tag, `${tag}-${Date.now().toString(36)}`);
  hireActor = { name: hire.name, email: hire.email, password: hire.password };
  admin = await apiAs(ADMIN);
  adminId = await userIdOf(admin);
  // The first HR setup creates the HR agent and preset A in one request (up to 2 minutes, ensureHrSetUp).
  const access = await ensureHrSetUp(admin);
  agentId = access.agentId ?? (await hrAccess(admin)).agentId ?? "";
  expect(agentId, "the HR agent exists").not.toBe("");
  const settings = await hrSettings(admin);
  expect(
    settings.profileFields?.length ?? 0,
    "the organization collects profile fields (preset A)",
  ).toBeGreaterThan(0);
  adminDmId = await agentDm(admin, agentId);
  const group = await ensureOnboardingGroup(admin, tag);
  groupId = group.id;
  groupName = group.name;
  payRouteId = (await ensureDirectRoute(admin, `Pay ${tag}`, adminId, null)).id;
  earlierHires = await retireEarlierHires(admin, hire);
  scripted = {
    hire: hireCalls(hire, groupId),
    profile: profileCalls(profileValues(settings.profileFields ?? [], hire)),
  };

  cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: true,
    toolCallsFor: (m: MentionPayload) => {
      if (m.agent.id !== agentId) return [];
      if (m.message.text.includes("[[hire]]")) return scripted.hire;
      if (m.message.text.includes("[[profile]]")) return scripted.profile;
      return [];
    },
  });
  await cell.start();
});

test.afterAll(async () => {
  if (savedChaseTime !== null) {
    await patchHrSettings(admin, { chaseTime: savedChaseTime }).catch(() => undefined);
  }
  await cell?.stop();
  for (const c of contexts) await c.close().catch(() => undefined);
  for (const api of [hireApi, admin]) await api?.dispose();
});

test("a hire told to the HR agent becomes a card, then an invitation the manager can copy", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/chat/dm/${adminDmId}`);

  // ---- ADMIN tells the HR agent; the fake model proposes `person.hire`; the server posts ONE hire card
  await say(page, `${hire.name} joins on ${hire.startLabel} in ${groupName} [[hire]]`);
  const title = `Add ${hire.name} (starts ${hire.startLabel})`;
  const cardId = await waitHrCard(admin, adminDmId, title, 90_000);
  const card = hrCardOf(page, cardId);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(title);
  await expect(card).toContainText(`Email: ${hire.email}`, { timeout: 15_000 });
  await expect(card).toContainText("Invitation: yes");
  await expect(card).toContainText(groupName);
  await card.scrollIntoViewIfNeeded();
  await pageChecks(page, hrCardSelector(cardId), "hire card");
  await captureReview(page, `0721-hire-card-${tag}`);

  // ---- Confirm → the person exists (active from the start date) and the invitation job makes the link
  await confirmCard(page, card, "Confirm");
  personId = await waitFor<Awaited<ReturnType<typeof hrPeople>>, string>(
    admin,
    "/hr/people",
    (people) => people.find((p) => p.displayName === hire.name && !earlierHires.includes(p.id))?.id,
    "the hire is in People",
    60_000,
  );
  const link = await waitFor<HrOnboardingView, string>(
    admin,
    `/hr/people/${personId}/onboarding`,
    (v) => (v.invitation.state === "pending" ? (v.invitation.link ?? undefined) : undefined),
    "the hire's invitation is pending with a link",
    60_000,
  );
  expect(link, "an invitation link").toContain("/invite/");

  // ---- The person page: "Invited · until …", the read-only link with Copy link
  await page.goto(`${BASE_URL}/hr/people/${personId}`);
  const box = page.getByTestId("hr-onboarding");
  await expect(box).toBeVisible({ timeout: 30_000 });
  await expect(box.getByTestId("hr-onboarding-invitation")).toContainText("Invited · until", {
    timeout: 30_000,
  });
  await expect(box.getByTestId("hr-onboarding-account")).toHaveText("Not linked yet");
  await expect(box.getByTestId("hr-invite-link")).toHaveValue(link);
  await expect(box.getByTestId("hr-invite-copy")).toContainText("Copy link");
  await box.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-onboarding"]', "invited");
  await captureReview(page, `0721-invited-${tag}`);
});

test("the hire signs up through the link and the HR agent welcomes them in their DM", async ({ browser }) => {
  test.setTimeout(240_000);
  expect(personId, "the hire's person").not.toBe("");
  const link = (await onboardingOf(admin, personId)).invitation.link ?? "";
  expect(link, "the pending invitation's link").toContain("/invite/");

  // ---- A fresh browser opens the link (on this stack's web) and joins with a name and a password
  const page = await openSignedOut(browser);
  await page.goto(`${BASE_URL}${new URL(link).pathname}`);
  const form = page.getByTestId("invite-form");
  await expect(form).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: /join/i })).toBeVisible();
  await expectNoSeriousA11y(page, '[data-testid="invite-form"]');
  await page.getByLabel("Your name").fill(hire.name);
  await page.getByLabel("Choose a password").fill(hire.password);
  await form.getByRole("button", { name: /join/i }).click();
  await expect(page).toHaveURL(/\/agent/, { timeout: 30_000 });

  // ---- The accept links the account to the person (by invitation id), then the welcome is posted
  await waitFor<HrOnboardingView, true>(
    admin,
    `/hr/people/${personId}/onboarding`,
    (v) => (v.linked ? true : undefined),
    "the hire's account is linked",
    60_000,
  );
  hireApi = await apiAs(hireActor);
  const welcome = await findMessage(
    hireApi,
    (body) => body.startsWith(`Welcome, ${hire.first}!`),
    "the HR agent's welcome reaches the hire's DM",
    90_000,
  );
  hireDmId = welcome.conversationId;
  expect(welcome.body).toContain("I'm the HR agent");
  expect(welcome.body).toContain("My HR › Profile");
  const fields = (await hrSettings(admin)).profileFields ?? [];
  for (const f of fields.filter((x) => x.required))
    expect(welcome.body, "the welcome lists the fields").toContain(f.label);

  await page.goto(`${BASE_URL}/chat/dm/${hireDmId}`);
  const selector = await agentMessage(page, welcome.messageId, `Welcome, ${hire.first}!`);
  await expect(page.locator(selector)).toContainText("My HR › Profile");
  // A plain message has no controls of its own (its actions open from a long press on phones): no touch list.
  await pageChecks(page, selector, "welcome dm", []);
  await captureReview(page, `0721-welcome-dm-${tag}`);
});

test("the hire answers, confirms the summary and the managers read that the profile is complete", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  expect(hireDmId, "the hire's DM with the HR agent").not.toBe("");
  const page = await open(browser, hireActor);
  await page.goto(`${BASE_URL}/chat/dm/${hireDmId}`);

  // ---- The answers; the fake model proposes them with `ocw_hr_profile`; ONE "Is this right?" card, the hire's own
  await say(page, "Here are my details [[profile]]");
  const cardId = await waitHrCard(hireApi, hireDmId, "Is this right?", 90_000);
  const card = hrCardOf(page, cardId);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(`${hire.name} Example`, { timeout: 15_000 });
  await card.scrollIntoViewIfNeeded();
  await pageChecks(page, hrCardSelector(cardId), "profile card");
  await captureReview(page, `0721-profile-card-${tag}`);

  await confirmCard(page, card, "Confirm");
  await waitFor<HrProfileView, true>(
    hireApi,
    "/hr/me/profile",
    (v) => (v.state === "complete" ? true : undefined),
    "the hire's profile is complete",
    60_000,
  );

  // ---- ADMIN's managers' conversation: "<name>'s profile is complete."
  const notice = await findMessage(
    admin,
    (body) => body.includes(`${hire.name}'s profile is complete.`),
    "the managers are told the profile is complete",
    90_000,
  );
  const adminPage = await open(browser, ADMIN);
  await adminPage.goto(`${BASE_URL}/chat/dm/${notice.conversationId}`);
  // The exact sentence is the API's (above); the rendered message is matched without the apostrophe's typography.
  const selector = await agentMessage(adminPage, notice.messageId, "profile is complete.");
  await expect(adminPage.locator(selector)).toContainText(hire.name);
  await pageChecks(adminPage, selector, "profile complete", []);
  await captureReview(adminPage, `0721-profile-complete-${tag}`);

  // ---- My HR › Profile: Complete, as the server says
  await page.goto(`${BASE_URL}/hr/me/profile`);
  const profile = page.getByTestId("hr-profile");
  await expect(profile).toBeVisible({ timeout: 30_000 });
  await expect(profile.getByTestId("hr-profile-status")).toContainText("Complete", { timeout: 30_000 });
  await pageChecks(page, '[data-testid="hr-profile"]', "my profile");
  await captureReview(page, `0721-my-profile-${tag}`);
});

test("a paid payout asks the hire, who answers Yes; the month counts it and goes out as Excel", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  // ---- The hire's terms on "Pay <tag>"; the month of their own built and confirmed; ADMIN (the payer) marks it paid
  await addMonthlyTerms(admin, personId, {
    effectiveFrom: hire.startDate,
    amountMinor: HIRE_PAY_MINOR,
    routeId: payRouteId,
  });
  const period = await freePeriod(admin, mobile ? 2033 : 2032);
  await buildAndConfirm(admin, period);
  const paid = await markPayoutPaid(admin, { period, routeId: payRouteId, payee: hire.name });

  // ---- The receipt card in the hire's DM: "Did you receive … for …?" with Yes / There is a problem
  const question = `Did you receive ${eur(paid.amountMinor)} for ${periodLabel(period)}?`;
  const cardId = await waitHrCard(hireApi, hireDmId, question, 90_000);
  const page = await open(browser, hireActor);
  await page.goto(`${BASE_URL}/chat/dm/${hireDmId}`);
  const card = hrCardOf(page, cardId);
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(question);
  await expect(card.getByTestId("agent-card-deny")).toContainText("There is a problem");
  await card.scrollIntoViewIfNeeded();
  await pageChecks(page, hrCardSelector(cardId), "receipt card");
  await captureReview(page, `0721-receipt-card-${tag}`);

  await confirmCard(page, card, "Yes");
  await waitFor<HrMe, true>(
    hireApi,
    "/hr/me",
    (me) =>
      me.payments.find((p) => p.payoutId === paid.payoutId)?.receiptStatus === "received" ? true : undefined,
    "the payment is recorded as received",
    60_000,
  );

  // ---- My HR › Pay: "Received on …"
  await page.goto(`${BASE_URL}/hr/me`);
  const mine = page.getByTestId("hr-me");
  await expect(mine).toBeVisible({ timeout: 30_000 });
  await expect(mine).toContainText("Received on", { timeout: 30_000 });
  await pageChecks(page, '[data-testid="hr-me"]', "my hr received");
  await captureReview(page, `0721-my-hr-received-${tag}`);

  // ---- The Month: "Received 1 of 1" on the route, as the server counts it
  const progress = (await (
    await admin.get(`/api/v1/hr/months/${period}/progress`)
  ).json()) as HrMonthProgress;
  expect(progress.routes.find((r) => r.routeId === payRouteId)?.received).toEqual({ done: 1, total: 1 });
  const adminPage = await open(browser, ADMIN);
  await adminPage.goto(`${BASE_URL}/hr/month?period=${period}`);
  const route = adminPage.getByTestId(`hr-progress-route-${payRouteId}`);
  await expect(route).toBeVisible({ timeout: 30_000 });
  await expect(route.getByTestId("hr-progress-received")).toHaveText("Received 1 of 1", { timeout: 30_000 });
  await route.scrollIntoViewIfNeeded();
  await pageChecks(adminPage, `[data-testid="hr-progress-route-${payRouteId}"]`, "month received");
  await captureReview(adminPage, `0721-month-received-${tag}`);

  // ---- Export to Excel: `hr-<period>.xlsx`, not empty, a zip ("PK")
  const exportLink = adminPage.getByTestId("hr-month-export");
  await expect(exportLink).toBeVisible({ timeout: 30_000 });
  await expect(exportLink).toContainText("Export to Excel");
  await exportLink.scrollIntoViewIfNeeded();
  await pageChecks(adminPage, '[data-testid="hr-month-run"]', "month export");
  await captureReview(adminPage, `0721-month-export-${tag}`);
  const [download] = await Promise.all([
    adminPage.waitForEvent("download", { timeout: 60_000 }),
    exportLink.click(),
  ]);
  expect(download.suggestedFilename()).toBe(`hr-${period}.xlsx`);
  const file = await download.path();
  const bytes = readFileSync(file);
  expect(bytes.length, "the workbook is not empty").toBeGreaterThan(0);
  expect(bytes.subarray(0, 2).toString("latin1"), "the workbook is a zip").toBe("PK");
});

test("on the chase day only the payer is reminded, in their DM, of what is still unmarked", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  // ---- A route whose chase day is the organization's today, the chase time at 00:00 (restored in afterAll)
  const zone = await hrZone(admin);
  const today = localDate(new Date(), zone);
  const chaseRoute = await ensureDirectRoute(admin, `Chase ${tag}`, adminId, Number(today.slice(8, 10)));
  const settings = await hrSettings(admin);
  if (settings.chaseTime !== "00:00") {
    savedChaseTime = settings.chaseTime;
    await patchHrSettings(admin, { chaseTime: "00:00" });
  }

  // ---- A past month of its own: Kai (no account) on that route, confirmed, the payout left unmarked
  const period = await freePeriod(admin, mobile ? 2016 : 2017);
  const { first, last } = periodBounds(period);
  const kaiName = `Kai Ros ${tag}`;
  kaiId = await createExternal(admin, { displayName: kaiName, groupId, first, last });
  await addMonthlyTerms(admin, kaiId, {
    effectiveFrom: first,
    amountMinor: CHASE_PAY_MINOR,
    routeId: chaseRoute.id,
  });
  await buildAndConfirm(admin, period);

  // ---- One quarter-hour tick (the agenda): ADMIN's DM with the HR agent lists their own unmarked row
  const line = `Chase ${tag} — pay ${kaiName} ${eur(CHASE_PAY_MINOR)} (${periodLabel(period)}).`;
  let chase: { id: string; body: string } | undefined;
  await enqueueTimeTick();
  const started = Date.now();
  let enqueuedAt = started;
  await expect
    .poll(
      async () => {
        chase = (await messagesIn(admin, adminDmId)).find((m) => m.body.includes(line));
        // The tick is idempotent (one run per period, route and person): a lost job is simply enqueued again.
        if (!chase && Date.now() - enqueuedAt > 30_000) {
          enqueuedAt = Date.now();
          await enqueueTimeTick();
        }
        return chase !== undefined;
      },
      { timeout: 120_000, intervals: [1_000, 2_000], message: "ADMIN is reminded of the unmarked payout" },
    )
    .toBe(true);
  const message = chase as unknown as { id: string; body: string };
  expect(message.body).toContain("you still have to mark:");
  expect(message.body).toContain("Open My payouts: /hr/payouts");

  // ---- Never the team: no channel (or channel thread) holds a chase sentence ADMIN can read
  const hits = await searchMessages(admin, "still have to mark");
  expect(
    hits.filter((h) => h.conversation.kind === "channel" || h.conversation.kind === "thread"),
    "no chase post in a channel",
  ).toEqual([]);

  const page = await open(browser, ADMIN);
  await page.goto(`${BASE_URL}/chat/dm/${adminDmId}`);
  const selector = await agentMessage(page, message.id, `pay ${kaiName}`);
  await pageChecks(page, selector, "chase dm", []);
  await captureReview(page, `0721-chase-dm-${tag}`);

  // ---- Privacy (HRO-05): the hire reads no one else's profile, no import template and no export
  expect([403, 404], "another person's profile is refused to the hire").toContain(
    (await hireApi.get(`/api/v1/hr/people/${kaiId}/profile`)).status(),
  );
  expect(
    (await hireApi.get("/api/v1/hr/import-templates")).status(),
    "import templates are managers only",
  ).toBe(403);
  expect(
    (await hireApi.get(`/api/v1/hr/months/${period}/export.xlsx`)).status(),
    "an export is managers only",
  ).toBe(403);
});

test("history comes in from Excel through a preview the HR agent explains", async ({ browser }) => {
  test.setTimeout(300_000);
  const year = mobile ? 2018 : 2019;
  const page = await open(browser, ADMIN);

  // ---- People › Import from Excel → upload the fictional workbook
  await page.goto(`${BASE_URL}/hr/people`);
  const importLink = page.locator('a[href="/hr/people/import"]').filter({ visible: true }).first();
  await expect(importLink).toBeVisible({ timeout: 30_000 });
  await importLink.click();
  const upload = page.getByTestId("hr-import-upload");
  await expect(upload).toBeVisible({ timeout: 30_000 });
  await page.locator("#hr-import-file").setInputFiles(FIXTURE);
  await expect(upload.getByRole("button", { name: "Upload" })).toBeEnabled({ timeout: 15_000 });
  await pageChecks(page, '[data-testid="hr-import-upload"]', "import upload");
  await captureReview(page, `0721-import-upload-${tag}`);
  await upload.getByRole("button", { name: "Upload" }).click();

  // ---- Match columns: this project's two sheets, their columns, EUR by default, then Check columns and the concepts
  const map = page.getByTestId("hr-import-map");
  await expect(map).toBeVisible({ timeout: 60_000 });
  await map.locator("#hr-import-people-sheet").selectOption({ label: `People ${tag}` });
  const people: Array<[string, string]> = [
    ["name", "Name"],
    ["startDate", "Start"],
    ["endDate", "End"],
    ["group", "Group"],
    ["basis", "Basis"],
    ["amount", "Monthly"],
    ["currency", "Currency"],
  ];
  for (const [field, header] of people) {
    await map.locator(`#hr-import-people-${field}`).selectOption({ label: header });
  }
  await map.locator("#hr-import-monthly-sheet").selectOption({ label: `Monthly ${tag}` });
  const monthly: Array<[string, string]> = [
    ["person", "Who"],
    ["period", "Month"],
    ["concept", "Concept"],
    ["amount", "Amount"],
  ];
  for (const [field, header] of monthly) {
    await map.locator(`#hr-import-monthly-${field}`).selectOption({ label: header });
  }
  await map.locator("#hr-import-currency").selectOption("EUR");
  await map.getByRole("button", { name: "Check columns" }).click();
  const concepts = map.getByTestId("hr-import-concepts");
  await expect(concepts).toBeVisible({ timeout: 60_000 });
  const kinds: Record<string, string> = { Salary: "Base pay", Bonus: "Bonus" };
  const conceptCount = await concepts.locator("select").count();
  expect(conceptCount, "the workbook's two concepts").toBe(2);
  for (let i = 0; i < conceptCount; i++) {
    const label = (await map.locator(`label[for="hr-import-concept-${i}"]`).innerText()).trim();
    const concept = Object.keys(kinds).find((k) => label.startsWith(k));
    expect(concept, `a known concept: ${label}`).toBeTruthy();
    await map.locator(`#hr-import-concept-${i}`).selectOption({ label: kinds[concept as string] as string });
  }
  const next = map.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeEnabled({ timeout: 15_000 });
  await concepts.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-import-map"]', "import map");
  await captureReview(page, `0721-import-map-${tag}`);
  await next.click();

  // ---- People: every name is a new person, chosen explicitly
  const names = page.getByTestId("hr-import-people");
  await expect(names).toBeVisible({ timeout: 30_000 });
  const fieldsets = names.locator("fieldset");
  await expect(fieldsets).toHaveCount(2, { timeout: 30_000 });
  await expect(names).toContainText(`Ana Pons ${tag}`);
  await expect(names).toContainText(`Bruno Gil ${tag}`);
  for (let i = 0; i < 2; i++) await names.locator(`#hr-import-name-${i}-create`).check();
  const toPreview = names.getByRole("button", { name: "Next", exact: true });
  await expect(toPreview).toBeEnabled({ timeout: 15_000 });
  await pageChecks(page, '[data-testid="hr-import-people"]', "import people");
  await captureReview(page, `0721-import-people-${tag}`);
  await toPreview.click();

  // ---- Preview: "The HR agent says", two new people, two past months
  const preview = page.getByTestId("hr-import-preview");
  await expect(preview).toBeVisible({ timeout: 60_000 });
  await expect(preview).toContainText("The HR agent says");
  const explanation = (await preview.locator("blockquote").innerText()).trim();
  expect(explanation.length, "the HR agent's explanation").toBeGreaterThan(0);
  await expect(preview.getByTestId("hr-import-period")).toHaveCount(2, { timeout: 15_000 });
  await expect(preview.getByTestId("hr-import-counts")).toContainText("New people");
  await pageChecks(page, '[data-testid="hr-import-preview"]', "import preview");
  await captureReview(page, `0721-import-preview-${tag}`);

  // ---- ADMIN's DM with the HR agent holds the explanation (the upload went there). It is posted by a job a
  // moment after the preview, and only while the import is still a preview: read it before confirming.
  const firstLine = explanation.split("\n")[0]?.slice(0, 60) ?? "";
  await expect
    .poll(
      async () =>
        (await messagesIn(admin, adminDmId)).some(
          (m) => m.authorKind === "agent" && m.body.replace(/\\/g, "").includes(firstLine),
        ),
      { timeout: 60_000, intervals: [1_000, 2_000], message: "the HR agent's explanation is in ADMIN's DM" },
    )
    .toBe(true);

  // ---- Confirm import → Import → "Imported."
  await preview.getByRole("button", { name: "Confirm import" }).click();
  const dialog = page.getByTestId("hr-import-confirm-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toContainText("2 new people");
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  const applied = preview.getByTestId("hr-import-applied");
  await expect(applied).toContainText("Imported. 2 people, 2 months", { timeout: 60_000 });
  await applied.scrollIntoViewIfNeeded();
  await pageChecks(page, '[data-testid="hr-import-preview"]', "import done");
  await captureReview(page, `0721-import-done-${tag}`);

  // ---- The imported month: closed and imported (never rebuilt), on the Month page with every step done
  const month = `${year}-04`;
  const view = (await (await admin.get(`/api/v1/hr/months/${month}`)).json()) as {
    status: string;
    imported?: boolean;
  };
  expect(view, "the imported month").toMatchObject({ status: "closed", imported: true });
  await page.goto(`${BASE_URL}/hr/month?period=${month}`);
  await expect(page.getByTestId("hr-month-stepper").locator('[aria-current="step"]')).toContainText("Paid", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("hr-month-export")).toBeVisible({ timeout: 30_000 });
  await pageChecks(page, '[data-testid="hr-month-run"]', "imported month");
  await captureReview(page, `0721-import-month-${tag}`);
});
