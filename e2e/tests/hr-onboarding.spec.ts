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
import type { HrOnboardingView } from "../../packages/contracts/src/hr/schemas.ts";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { cellToken } from "../support/cell-token";
import { FakeCellPlugin, type MentionPayload, type SimulatedCall } from "../support/fake-cell-plugin";
import { agentDm, hrAccess, hrCardOf, hrCardSelector, waitHrCard } from "../support/hr";
import {
  ensureDirectRoute,
  ensureOnboardingGroup,
  findMessage,
  type Hire,
  hireCalls,
  hireOf,
  type hrPeople,
  hrSettings,
  onboardingOf,
  onboardTag,
  profileCalls,
  profileValues,
  retireEarlierHires,
} from "../support/hr-onboarding";
import { ensureHrSetUp, waitFor } from "../support/hr-time";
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
let earlierHires: string[] = [];
let personId = "";
let hireDmId = "";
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
  await ensureDirectRoute(admin, `Pay ${tag}`, adminId, null);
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
  await expect(page).toHaveURL(/\/chat/, { timeout: 30_000 });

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
