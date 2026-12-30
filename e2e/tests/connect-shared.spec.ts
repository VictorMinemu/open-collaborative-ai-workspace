import { randomBytes } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import type { ConnectLanguage } from "../../packages/contracts/src/connect";
import { connectText } from "../../packages/contracts/src/connect-copy";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, ensureMember, openAs } from "../support/actors";
import { agentMessages, send, startCell, tagOf } from "../support/agent-section";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { ANA } from "../support/approvals-notices";
import { FAKE_MCP_HOST, FAKE_URL, openPersonalAgentChat } from "../support/bot-tools";
import {
  askerView,
  BEN,
  CONNECT_CARD,
  cardIs,
  cardMessageId,
  chipOf,
  connectCards,
  connectionStatus,
  countKeyTap,
  expectPlainWords,
  fakeKeyedAccepts,
  fakeSignsInAs,
  freshConnectAgent,
  MICROSOFT,
  type NotionServer,
  nextConnections,
  noSettingsNavigation,
  privateAudience,
  rowOf,
  seedKeyedService,
  seedMicrosoftCompanyApp,
  seedSharedMailbox,
  seedSignInService,
  setRegistryInstalls,
  tapControl,
  tapsOn,
  teamsOf,
  twoUnitsNamed,
  waitMirrorSynced,
  whoCanUse,
} from "../support/connect";
import { SAM_ADMIN, samAdminApi } from "../support/connector-find";
import type { CardActionPayload, FakeCellPlugin, TurnToolRequest } from "../support/fake-cell-plugin";
import { test } from "../support/keys-test";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { ADMIN } from "./env";

/**
 * Phase 07.41 plan 23 (D-02 … D-05, R-02, R-03, R-06, Pitfall 5; CC-11, CC-13, CC-14; UI-SPEC flows B–E, W1–W5): the
 * shared and member connect flows end to end in a real browser, against the real API, the fake cell (it runs the
 * `[[call …]]` directives in a message exactly like the plugin), the fake OAuth MCP (with the pre-registered `ocw-e2e`
 * client as the company's own app), the fake public list and the fake keyed MCP.
 *
 * - Flow B: Sam (admin) says one sentence; two sign-in cards in sentence order; two taps; 07.40's "who can use" holds
 *   exactly the audience each card stated (T-07.41-23-03). With two teams named Soporte, card 2 first asks which: 3 taps.
 * - Flow C: "Conecta Outlook para otros", without saying whom (ADR-0182: silence is "just me"): Who is it for? → A team → check Soporte → sign in for Soporte: 3 taps.
 * - One name per request (07.41-23 follow-up): whichever way it goes, every card says "Outlook" as the person said it.
 *   The sign-in line adds "(Microsoft 365)" only for a server at Microsoft's own address, so never against the fake here.
 *   Two teams named Soporte ask "¿Qué Soporte?".
 * - Flow D: Ana (standard) asks for the whole company: one tap keeps it for her; on a service the company does not hold,
 *   one tap asks an admin and the proposal is in the admin's list.
 * - Flow E: Ana's agent uses Gmail while two team mailboxes fit: one "Which mailbox?" card, one tap; the next call in the
 *   same chat asks nothing.
 * - The public list (R-02): Tasks is installed for Ana alone (Ben never sees it, T-07.41-23-02); with the organization's
 *   switch off, the same request offers only "Ask an admin" and installs nothing.
 * - The key canary (Pitfall 5, T-07.41-23-01): a pasted key never shows in the page, an input, storage or the console,
 *   and only its one `POST …/secret` carries it, after a rejected key and after the accepted one.
 * - Every widget passes axe (light and dark), keeps its touch targets at 44 px below 1024 and never scrolls sideways;
 *   screenshots at this project's width (1440 desktop, 390 mobile), light and dark, with reduced motion, go only to
 *   `OCW_E2E_SCREENSHOT_DIR`, outside Git (T-07.41-23-04).
 *
 * Every case counts its taps against the UI-SPEC budget (the vendor's consent screen excluded), records every main-frame
 * navigation and fails on `/settings`, and checks every card's words against `FORBIDDEN_CONNECT_WORDS`.
 */

// The API reaches the fakes as `fake-mcp` and `fake-registry` (OCW_EGRESS_TEST_HOSTS); the browser maps the same names,
// so each sign-in round trip sees one issuer (a public-list service answers at the registry's own origin).
test.use({
  launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1, MAP fake-registry 127.0.0.1"] },
});
// Not serial: each case builds what it needs (world() is idempotent), so one failure never hides the others' results.

const WAIT = { timeout: 30_000 };
const ES: ConnectLanguage = "es";

/** The call the model makes for a sentence (the fake cell runs it). */
const connectCall = (body: Record<string, unknown>) =>
  `[[call ocw_connect ${JSON.stringify({ ...body, language: ES })}]]`;

interface World {
  sam: APIRequestContext;
  samId: string;
  ana: APIRequestContext;
  anaId: string;
  ben: APIRequestContext;
  benId: string;
  /** Operaciones › Soporte (Ana, Ben) and Operaciones › Info (Ana). */
  soporte: string;
  info: string;
}

/** Sam (admin), Ana and Ben (standard); Soporte (Ana, Ben) and Info (Ana) under Operaciones. */
async function world(): Promise<World> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  const benId = await ensureMember(admin, BEN, "standard");
  await admin.dispose();
  const { samAdmin: sam, samAdminId: samId } = await samAdminApi();
  const ops = await ensureUnit(sam, "department", "Operaciones", null);
  const soporte = await ensureUnit(sam, "team", "Soporte", ops);
  const info = await ensureUnit(sam, "team", "Info", ops);
  await ensureUnitRole(sam, soporte, anaId, "member");
  await ensureUnitRole(sam, soporte, benId, "member");
  await ensureUnitRole(sam, info, anaId, "member");
  return { sam, samId, ana: await apiAs(ANA), anaId, ben: await apiAs(BEN), benId, soporte, info };
}

async function dispose(w: World | null) {
  for (const api of [w?.sam, w?.ana, w?.ben]) await api?.dispose().catch(() => undefined);
}

interface Chat {
  context: BrowserContext;
  page: Page;
  nav: ReturnType<typeof noSettingsNavigation>;
}

/** `who` signed in at this project's width with reduced motion, in their agent's chat, Settings watched. */
async function openChat(
  browser: Browser,
  who: Actor,
  info: TestInfo,
  agent: { id: string; dmId: string },
): Promise<Chat> {
  const { context, page } = await openAs(browser, who, info.project.name);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const nav = noSettingsNavigation(page);
  await openPersonalAgentChat(page, agent.id, agent.dmId);
  return { context, page, nav };
}

/** Sends `text` and answers the `n` `ocw_connect` calls the cell made for `agentId` (in order). */
async function say(
  page: Page,
  cell: FakeCellPlugin,
  agentId: string,
  text: string,
  n = 1,
): Promise<TurnToolRequest[]> {
  const from = cell.connectRequests.length;
  await send(page, text);
  const mine = () => cell.connectRequests.slice(from).filter((r) => r.sent.agentId === agentId);
  await expect.poll(() => mine().length, { ...WAIT, message: `${n} ocw_connect call(s)` }).toBe(n);
  return mine();
}

/** After a sign-in tap: the vendor, the API's callback, and back in the same chat with the agent's header. */
async function backInChat(page: Page, chat: Chat, dmId: string, host = FAKE_MCP_HOST) {
  const from = chat.nav.visited.length;
  await expect
    .poll(() => chat.nav.visited.slice(from).some((u) => u.includes("/api/v1/connectors/oauth/callback?")), {
      ...WAIT,
      message: "the API's sign-in callback",
    })
    .toBe(true);
  expect(chat.nav.visited.slice(from).some((u) => u.startsWith(`http://${host}/mcp-oauth/authorize?`))).toBe(
    true,
  );
  await expect(page).toHaveURL(new RegExp(dmId), WAIT);
  await expect(page.getByTestId("agent-chat-header")).toBeVisible(WAIT);
}

/** The approved card action the bot got for the card `messageId` (its turn goes on after the tap). */
async function botContinues(cell: FakeCellPlugin, messageId: string): Promise<CardActionPayload> {
  const event = await cell.waitFor((e) => {
    if (e.type !== "agent.card_action.v1") return false;
    const a = (e.data as unknown as CardActionPayload).cardAction;
    return a.messageId === messageId && a.outcome === "approved";
  }, 30_000);
  return event.data as unknown as CardActionPayload;
}

/** "toda la empresa": the company's name inside a receipt sentence, as the card words it. */
const companyWords = (language: ConnectLanguage) => {
  const words = connectText(language, "who_company");
  return words.charAt(0).toLocaleLowerCase(language) + words.slice(1);
};

/** Screenshot names this run saved (listed in the summary). */
const saved: string[] = [];

/**
 * The widget evidence: axe on every connect card (light and dark), 44 px targets below 1024, nothing scrolls sideways,
 * plain words; then `<name>-<1440|390>` and its `-dark` twin, with reduced motion (`openChat`).
 */
async function evidence(page: Page, card: Locator, name: string): Promise<void> {
  await card.scrollIntoViewIfNeeded();
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expectNoSeriousA11y(page, CONNECT_CARD);
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await expectTouchTargets(page, card.getByTestId("connect-card"));
  await expectNoSidewaysScroll(page, name);
  await expectPlainWords(card);
  const file = `${name}-${tagOf(test.info().project.name)}`;
  await captureReview(page, file);
  saved.push(`${file}.png`, `${file}-dark.png`);
}

async function closeAll(cell: FakeCellPlugin | null, ...contexts: Array<BrowserContext | null>) {
  await cell?.stop().catch(() => undefined);
  for (const c of contexts) await c?.close().catch(() => undefined);
}

test.beforeAll(() => {
  expect(
    FAKE_URL,
    "OCW_E2E_FAKE_URL (the fake OAuth MCP and registry) is set by scripts/e2e-isolated.sh",
  ).not.toBe("");
});

test.afterAll(() => {
  if (saved.length > 0) console.log(`[connect-shared] screenshots: ${saved.join(", ")}`);
});

/**
 * The sign-in line when the person says Outlook (07.41-23 follow-up): their word. The provider is added only for a server
 * at the reviewed entry's own address; the company app here answers at the fake's, so it reads "Outlook" alone.
 */
const OUTLOOK_SIGN_IN = "Outlook";

/** Sam's sentence for two mailboxes (UI-SPEC flow B), with the two calls the model makes for it, in order. */
const TWO_MAILBOXES = `Conecta info@ de Outlook a toda la empresa y soporte@ solo al equipo Soporte ${connectCall(
  {
    service: "Outlook",
    account: "info@",
    for: { kind: "company" },
  },
)} ${connectCall({ service: "Outlook", account: "soporte@", for: { kind: "teams", names: ["Soporte"] } })}`;

test("flow B: one sentence, two sign-in cards in order, two taps; who can use each is exactly what its card said", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  try {
    w = await world();
    const ms = await seedMicrosoftCompanyApp(w.sam);
    const atlas = await freshConnectAgent(SAM_ADMIN, w.sam, w.samId, "Atlas");
    cell = await startCell();
    chat = await openChat(browser, SAM_ADMIN, info, atlas);
    const { page } = chat;

    // 0. Two calls, two sign-in cards, in the sentence's order; nothing is saved before a tap.
    const asked = await say(page, cell, atlas.id, TWO_MAILBOXES, 2);
    expect(asked.map((r) => r.body)).toEqual(
      ["info@", "soporte@"].map((label) => ({
        ok: true,
        outcome: "card_posted",
        // The person's word, as after a question card (07.41-23 follow-up).
        service: "Outlook",
        label,
        card: "sign_in",
      })),
    );
    await expect(connectCards(page)).toHaveCount(2, WAIT);
    const first = connectCards(page).nth(0);
    const second = connectCards(page).nth(1);
    await cardIs(first, "sign_in");
    await cardIs(second, "sign_in");
    const one = await askerView(w.sam, await cardMessageId(first));
    const two = await askerView(w.sam, await cardMessageId(second));
    expect(one).toMatchObject({
      widget: "sign_in",
      label: "info@",
      labelKind: "mailbox",
      audience: { kind: "company" },
    });
    expect(two).toMatchObject({
      widget: "sign_in",
      label: "soporte@",
      labelKind: "mailbox",
      audience: { kind: "teams", names: ["Soporte"], people: 2 },
    });
    const everyone = (one.audience as { people: number }).people;
    expect(everyone).toBeGreaterThanOrEqual(4);
    await expect(first.getByTestId("connect-audience")).toHaveText(
      connectText(ES, "audience_company", { n: everyone }),
    );
    await expect(first.getByTestId("connect-card")).toContainText(
      connectText(ES, "account_hint_mailbox", { label: "info@" }),
    );
    await expect(second.getByTestId("connect-audience")).toHaveText(
      connectText(ES, "audience_teams", { names: "Soporte", n: 2 }),
    );
    await expect(second.getByTestId("connect-card")).toContainText(
      connectText(ES, "account_hint_mailbox", { label: "soporte@" }),
    );
    for (const card of [first, second]) {
      await expect(card.getByTestId("connect-sign-in")).toHaveAccessibleName(
        connectText(ES, "sign_in_cta", { service: OUTLOOK_SIGN_IN }),
      );
    }
    expect((await whoCanUse(w.sam, ms.id)).accounts).toEqual([]);
    await evidence(page, second, "0741-shared-sign-in-pair");

    // 1. Card 1: Microsoft (the company's own app) → back → the receipt for the whole company.
    await fakeSignsInAs("info@fake-mcp.test");
    expect(await tapControl(page, first.getByTestId("connect-sign-in"))).toBe(1);
    await backInChat(page, chat, atlas.dmId);
    const firstDone = connectCards(page).nth(0);
    await cardIs(firstDone, "receipt", "done");
    await expect(firstDone.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_shared", { label: "info@", audience: companyWords(ES) }),
    );
    await expect(firstDone).toContainText(connectText(ES, "receipt_shared_sub", { n: everyone }));
    await expect(agentMessages(page, "Connected Outlook (info@). Continuing.").last()).toBeVisible(WAIT);
    expect(teamsOf(await whoCanUse(w.sam, ms.id), "info@")).toEqual(["company"]);
    expect(teamsOf(await whoCanUse(w.sam, ms.id), "soporte@")).toBeNull();

    // 2. Card 2 still waits, and now says which account Microsoft may sign in as (the same-service hint).
    const secondNow = connectCards(page).nth(1);
    await cardIs(secondNow, "sign_in");
    await expect(secondNow.getByTestId("connect-card")).toContainText(
      connectText(ES, "same_service_hint", { service: "Outlook", previous: "info@", label: "soporte@" }),
    );
    await fakeSignsInAs("soporte@fake-mcp.test");
    expect(await tapControl(page, secondNow.getByTestId("connect-sign-in"))).toBe(2);
    await backInChat(page, chat, atlas.dmId);
    const secondDone = connectCards(page).nth(1);
    await cardIs(secondDone, "receipt", "done");
    await expect(secondDone.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_shared", { label: "soporte@", audience: "Soporte" }),
    );
    await expect(secondDone).toContainText(connectText(ES, "receipt_shared_sub", { n: 2 }));
    await expect(agentMessages(page, "Connected Outlook (soporte@). Continuing.").last()).toBeVisible(WAIT);

    // T-07.41-23-03: each account's audience is exactly what its card stated.
    const who = await whoCanUse(w.sam, ms.id);
    expect(teamsOf(who, "info@")).toEqual(["company"]);
    expect(teamsOf(who, "soporte@")).toEqual(["Soporte"]);
    const soporteAudience = who.accounts.find((a) => a.label === "soporte@")?.audience as {
      units?: Array<{ id: string }>;
    };
    expect(soporteAudience.units?.map((u) => u.id)).toEqual([w.soporte]);
    await expect(connectCards(page)).toHaveCount(2);
    for (const card of [firstDone, secondDone]) await expectPlainWords(card);
    await evidence(page, secondDone, "0741-shared-receipt-pair");

    expect(tapsOn(page)).toBe(2);
    chat.nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});

test("flow C: “Conecta Outlook para otros” without saying whom: Who is it for? → A team → Soporte → sign in for Soporte, 3 taps", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  try {
    w = await world();
    const ms = await seedMicrosoftCompanyApp(w.sam);
    const atlas = await freshConnectAgent(SAM_ADMIN, w.sam, w.samId, "Atlas");
    cell = await startCell();
    chat = await openChat(browser, SAM_ADMIN, info, atlas);
    const { page } = chat;

    const [asked] = await say(
      page,
      cell,
      atlas.id,
      `Conecta Outlook para otros ${connectCall({ service: "Outlook", for: { kind: "ask" } })}`,
    );
    // Every card names the service as the person said it, as flow B's do (07.41-23 follow-up).
    expect(asked?.body).toEqual({ ok: true, outcome: "card_posted", service: "Outlook", card: "choice" });
    const card = connectCards(page).last();
    await cardIs(card, "choice");
    await expect(card.getByTestId("connect-card")).toContainText(connectText(ES, "who_for"));
    const labels = (["who_me", "who_company", "who_team", "who_people"] as const).map((k) =>
      connectText(ES, k),
    );
    await expect(card.locator('button[data-testid^="connect-chip-"]')).toHaveText(labels);
    await evidence(page, card, "0741-shared-who-for");

    // 1. Keyboard only: Tab walks the chips in order; Enter on "A team" decides (one tap).
    await chipOf(card, labels[0] as string).focus();
    await page.keyboard.press("Tab");
    await expect(chipOf(card, labels[1] as string)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(chipOf(card, labels[2] as string)).toBeFocused();
    countKeyTap(page);
    await page.keyboard.press("Enter");

    // 2. The same card becomes the searchable team checklist; checking Soporte is the second tap.
    const search = card.getByTestId("connect-search");
    await expect(search).toBeVisible(WAIT);
    await cardIs(card, "choice");
    await search.fill("Sopor");
    // A team row reads "{name}, {n people}": Operaciones' Soporte has Ana and Ben (another Soporte may exist, empty).
    const soporte = rowOf(card, `Soporte, ${connectText(ES, "cta_n_people", { n: 2 })}`);
    await expect(soporte).toHaveCount(1, WAIT);
    // Keyboard only: Tab walks from the search through the matching rows (an empty Soporte from another test's
    // world may sort first) until it reaches Operaciones' Soporte.
    await search.focus();
    for (let i = 0; i < 6 && !(await soporte.evaluate((el) => el === document.activeElement)); i++) {
      await page.keyboard.press("Tab");
    }
    await expect(soporte).toBeFocused();
    countKeyTap(page);
    await page.keyboard.press("Space");
    await expect(soporte).toHaveAttribute("aria-pressed", "true");
    const commit = card.getByTestId("connect-choice-commit");
    await expect(commit).toHaveAccessibleName(
      connectText(ES, "sign_in_cta_for", { service: OUTLOOK_SIGN_IN, audience: "Soporte" }),
    );
    expect((await whoCanUse(w.sam, ms.id)).accounts).toEqual([]);
    await evidence(page, card, "0741-shared-multi-select");

    // 3. The commit is the sign-in itself (R-03): Microsoft → back → the receipt for Soporte.
    await fakeSignsInAs("soporte@fake-mcp.test");
    expect(await tapControl(page, commit)).toBe(3);
    await backInChat(page, chat, atlas.dmId);
    const done = connectCards(page).last();
    await cardIs(done, "receipt", "done");
    const view = await askerView(w.sam, await cardMessageId(done));
    expect(view).toMatchObject({
      outcome: "connected",
      audience: { kind: "teams", names: ["Soporte"], people: 2 },
    });
    // No account was named: the receipt names the service as she said it.
    expect(view.label ?? null).toBeNull();
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_shared", { label: "Outlook", audience: "Soporte" }),
    );
    await expect(done).toContainText(connectText(ES, "receipt_shared_sub", { n: 2 }));
    const who = await whoCanUse(w.sam, ms.id);
    expect(who.accounts).toHaveLength(1);
    expect(teamsOf(who, String(who.accounts[0]?.label))).toEqual(["Soporte"]);
    await expect(connectCards(page)).toHaveCount(1);
    await evidence(page, done, "0741-shared-team-receipt");

    expect(tapsOn(page)).toBe(3);
    chat.nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});

test("flow B with two teams named Soporte: card 2 first asks which, one tap; 3 taps in all", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  const createdTeams: string[] = [];
  try {
    w = await world();
    const [opsSoporte, ventasSoporte] = await twoUnitsNamed(
      w.sam,
      "Soporte",
      ["Operaciones", "Ventas"],
      createdTeams,
    );
    expect(opsSoporte).toBe(w.soporte);
    const ms = await seedMicrosoftCompanyApp(w.sam);
    const atlas = await freshConnectAgent(SAM_ADMIN, w.sam, w.samId, "Atlas");
    cell = await startCell();
    chat = await openChat(browser, SAM_ADMIN, info, atlas);
    const { page } = chat;

    const asked = await say(page, cell, atlas.id, TWO_MAILBOXES, 2);
    expect(asked.map((r) => (r.body as { card?: string }).card)).toEqual(["sign_in", "choice"]);
    await expect(connectCards(page)).toHaveCount(2, WAIT);
    const first = connectCards(page).nth(0);
    const second = connectCards(page).nth(1);
    await cardIs(first, "sign_in");
    await cardIs(second, "choice");
    const which = await askerView(w.sam, await cardMessageId(second));
    expect(which).toMatchObject({ question: "which_team", multi: false, named: "Soporte" });
    expect(
      (which.options as Array<{ label: string; detail: string }>).map((o) => [o.label, o.detail]).sort(),
    ).toEqual([
      ["Soporte", "Operaciones"],
      ["Soporte", "Ventas"],
    ]);
    // 07.41-23 follow-up: the UI-SPEC's "¿Qué Soporte?", never the generic "¿Qué equipo?".
    await expect(second.getByTestId("connect-card")).toContainText(
      connectText(ES, "which_named", { name: "Soporte" }),
    );
    await expect(second.getByTestId("connect-card")).not.toContainText(connectText(ES, "which_team"));
    await expect(chipOf(second, "Operaciones")).toHaveCount(1);
    await expect(chipOf(second, "Ventas")).toHaveCount(1);
    await evidence(page, second, "0741-shared-which-team");

    // +1: the Soporte of Operaciones; the same card becomes its sign-in.
    expect(await tapControl(page, chipOf(second, "Operaciones"))).toBe(1);
    await cardIs(second, "sign_in");
    await expect(second.getByTestId("connect-audience")).toHaveText(
      connectText(ES, "audience_teams", { names: "Soporte", n: 2 }),
    );
    // Both cards sign in under the same name, whichever asked a question first.
    for (const c of [first, second]) {
      await expect(c.getByTestId("connect-sign-in")).toHaveAccessibleName(
        connectText(ES, "sign_in_cta", { service: OUTLOOK_SIGN_IN }),
      );
    }

    await fakeSignsInAs("info@fake-mcp.test");
    expect(await tapControl(page, first.getByTestId("connect-sign-in"))).toBe(2);
    await backInChat(page, chat, atlas.dmId);
    await cardIs(connectCards(page).nth(0), "receipt", "done");
    await fakeSignsInAs("soporte@fake-mcp.test");
    expect(await tapControl(page, connectCards(page).nth(1).getByTestId("connect-sign-in"))).toBe(3);
    await backInChat(page, chat, atlas.dmId);
    await cardIs(connectCards(page).nth(1), "receipt", "done");

    const who = await whoCanUse(w.sam, ms.id);
    expect(teamsOf(who, "info@")).toEqual(["company"]);
    const soporteAccount = who.accounts.find((a) => a.label === "soporte@");
    expect(soporteAccount, "soporte@ is saved").toBeTruthy();
    const units = (soporteAccount?.audience as { units?: Array<{ id: string }> } | undefined)?.units;
    expect(units?.map((u) => u.id)).toEqual([opsSoporte]);
    expect(units?.map((u) => u.id)).not.toContain(ventasSoporte);
    for (const card of [connectCards(page).nth(0), connectCards(page).nth(1)]) await expectPlainWords(card);

    expect(tapsOn(page)).toBe(3);
    chat.nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    // The next viewport starts with one Soporte again. Only remove teams this case created.
    if (w) for (const id of createdTeams) expect((await w.sam.delete(`/api/v1/units/${id}`)).ok()).toBe(true);
    await dispose(w);
  }
});

test("flow D: a member who asks for the whole company keeps it for herself in one tap, or asks an admin in one", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  try {
    w = await world();
    await seedMicrosoftCompanyApp(w.sam);
    const nova = await freshConnectAgent(ANA, w.ana, w.anaId, "Nova");
    cell = await startCell();
    chat = await openChat(browser, ANA, info, nova);
    const { page } = chat;

    // Run 1, Microsoft 365 (the company holds it): only "Just for me", which becomes her own sign-in.
    const [asked] = await say(
      page,
      cell,
      nova.id,
      `Conecta Outlook para toda la empresa ${connectCall({ service: "Outlook", for: { kind: "company" } })}`,
    );
    // A question card names the service as the person said it, and so does every card after it.
    expect(asked?.body).toEqual({ ok: true, outcome: "card_posted", service: "Outlook", card: "choice" });
    const card = connectCards(page).last();
    await cardIs(card, "choice");
    await expect(card.getByTestId("connect-card")).toContainText(connectText(ES, "over_reach"));
    await expect(card.locator('button[data-testid^="connect-chip-"]')).toHaveText([
      connectText(ES, "just_for_me"),
    ]);
    await evidence(page, card, "0741-shared-over-reach");
    expect(await tapControl(page, chipOf(card, connectText(ES, "just_for_me")))).toBe(1);
    await cardIs(card, "sign_in");
    await expect(card.getByTestId("connect-audience")).toHaveText(privateAudience(ES));
    // Keyboard: Enter on the focused sign-in button is the tap.
    await card.getByTestId("connect-sign-in").focus();
    countKeyTap(page);
    await page.keyboard.press("Enter");
    await backInChat(page, chat, nova.dmId);
    const mine = connectCards(page).last();
    await cardIs(mine, "receipt", "done");
    await expect(mine.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_me", { service: "Outlook" }),
    );
    await expect.poll(() => connectionStatus(w?.ana as APIRequestContext, MICROSOFT), WAIT).toBe("connected");
    expect(await connectionStatus(w.ben, MICROSOFT)).toBe("not_connected");
    expect(tapsOn(page)).toBe(2);

    // Run 2, Linear (a reviewed service nobody added): "Ask an admin" files her proposal; the card says so, no Undo.
    const [linear] = await say(
      page,
      cell,
      nova.id,
      `Conecta Linear para toda la empresa ${connectCall({ service: "Linear", for: { kind: "company" } })}`,
    );
    expect(linear?.body).toEqual({ ok: true, outcome: "card_posted", service: "Linear", card: "choice" });
    await expect(connectCards(page)).toHaveCount(2, WAIT);
    const ask = connectCards(page).last();
    await cardIs(ask, "choice");
    await expect(ask.locator('button[data-testid^="connect-chip-"]')).toHaveText([
      connectText(ES, "just_for_me"),
      connectText(ES, "ask_admin"),
    ]);
    expect(await tapControl(page, chipOf(ask, connectText(ES, "ask_admin")))).toBe(3);
    await cardIs(ask, "receipt", "done");
    await expect(ask.getByTestId("connect-card")).toContainText(connectText(ES, "asked_admin"));
    await expect(ask.getByTestId("connect-undo")).toHaveCount(0);
    await expect(ask.getByTestId("connect-card").locator("button")).toHaveCount(0);
    const listed = await w.sam.get("/api/v1/connector-proposals?status=pending");
    expect(listed.ok(), `proposals: ${listed.status()}`).toBe(true);
    const { proposals } = (await listed.json()) as {
      proposals: Array<{
        directoryId: string | null;
        id: string;
        proposer: { id: string };
        status: string;
        conversationId: string | null;
      }>;
    };
    const filed = proposals.filter((p) => p.directoryId === "linear-mcp" && p.proposer.id === w?.anaId);
    expect(filed).toEqual([expect.objectContaining({ status: "pending", conversationId: nova.dmId })]);
    await expectPlainWords(ask);
    await evidence(page, ask, "0741-shared-asked-admin");

    expect(tapsOn(page)).toBe(3);
    chat.nav.check();
    // The next viewport asks again: a service already proposed is refused, so hers is taken back.
    expect((await w.ana.post(`/api/v1/connector-proposals/${filed[0]?.id}/withdraw`)).ok()).toBe(true);
  } finally {
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});

test("flow E: two team mailboxes fit Ana's agent: one “Which mailbox?” card, one tap; the next call asks nothing", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  try {
    w = await world();
    const gmail = await seedSignInService(w.sam, "Gmail");
    const opened = await w.sam.patch(`/api/v1/mcp-servers/${gmail.id}`, { data: { personalAllowed: true } });
    expect(opened.ok(), `personal agents may use Gmail: ${await opened.text()}`).toBe(true);
    // Two equally specific team mailboxes Ana can use (07.40 ranks a team above the company: a tie needs two teams).
    await fakeSignsInAs("soporte@fake-mcp.test");
    await seedSharedMailbox(w.sam, { service: gmail, label: "soporte@", unit: w.soporte });
    await fakeSignsInAs("info@fake-mcp.test");
    await seedSharedMailbox(w.sam, { service: gmail, label: "info@", unit: w.info });
    await fakeSignsInAs(null);
    const whoami = `${gmail.safeName}__whoami`;
    const nova = await freshConnectAgent(ANA, w.ana, w.anaId, "Nova");
    const granted = await w.ana.patch(`/api/v1/agents/${nova.id}/capabilities`, {
      data: { tools: [{ sourceKind: "mcp", sourceId: gmail.id, tool: whoami }] },
    });
    expect(granted.ok(), `Nova may read the mailbox: ${granted.status()} ${await granted.text()}`).toBe(true);
    cell = await startCell();
    chat = await openChat(browser, ANA, info, nova);
    const { page } = chat;
    const READ = `¿Qué hay en el buzón? [[call ocw_connector_call ${JSON.stringify({
      connector: gmail.safeName,
      tool: "whoami",
      arguments: {},
    })}]]`;
    const calls = () => cell?.connectorRequests.filter((r) => r.route === "/connectors/call") ?? [];

    // The call meets a tie: one card for Ana, and the model reads that she was asked.
    const before = calls().length;
    await send(page, READ);
    await expect.poll(() => calls().length, WAIT).toBe(before + 1);
    expect(calls().at(-1)?.status).toBe(409);
    await expect(
      agentMessages(page, "Tool ocw_connector_call: refused (account_choice_required)").last(),
    ).toBeVisible(WAIT);
    await expect(connectCards(page)).toHaveCount(1, WAIT);
    const card = connectCards(page).last();
    await cardIs(card, "choice");
    const view = await askerView(w.ana, await cardMessageId(card));
    expect(view).toMatchObject({ question: "which_mailbox", multi: false });
    const language = view.language as ConnectLanguage;
    expect((view.options as Array<{ label: string }>).map((o) => o.label).sort()).toEqual([
      "info@",
      "soporte@",
    ]);
    await expect(card.getByTestId("connect-card")).toContainText(connectText(language, "which_mailbox"));
    await evidence(page, card, "0741-shared-which-mailbox");

    // One tap: the choice holds for this chat, and the bot's call goes on.
    expect(await tapControl(page, chipOf(card, "soporte@"))).toBe(1);
    await cardIs(card, "choice", "done");
    // Done: the chips give way to the state line, and the server holds soporte@ as the one choice.
    await expect(card.getByTestId("connect-state-line")).toBeVisible(WAIT);
    await expect(card.locator('button[data-testid^="connect-chip-"]')).toHaveCount(0);
    const chosen = await askerView(w.ana, await cardMessageId(card));
    const soporte = (chosen.options as Array<{ id: string; label: string }>).find(
      (o) => o.label === "soporte@",
    );
    expect(chosen.selectedIds).toEqual([soporte?.id]);
    const action = await botContinues(cell, await cardMessageId(card));
    expect(action.cardAction.connected).toMatchObject({ service: "Gmail", label: "soporte@" });
    await expect(agentMessages(page, "Connected Gmail (soporte@). Continuing.").last()).toBeVisible(WAIT);

    // The next call in the same chat asks nothing: it runs on the chosen mailbox, and no card is posted.
    const again = calls().length;
    await send(page, READ);
    await expect.poll(() => calls().length, WAIT).toBe(again + 1);
    expect(calls().at(-1)?.status, JSON.stringify(calls().at(-1)?.body)).toBe(200);
    await expect(agentMessages(page, "Tool ocw_connector_call: ").last()).toContainText("subject", WAIT);
    await expect(connectCards(page)).toHaveCount(1);
    await expectPlainWords(card);

    expect(tapsOn(page)).toBe(1);
    chat.nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});

test("the public list: Tasks is installed for Ana alone; with the switch off the same request offers only Ask an admin", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  let benChat: Chat | null = null;
  try {
    w = await world();
    await setRegistryInstalls(w.sam, true);
    await waitMirrorSynced(w.sam);
    const sam = w.sam;
    const tasksServers = async () => {
      const res = await sam.get("/api/v1/mcp-servers");
      expect(res.ok()).toBe(true);
      const { servers } = (await res.json()) as { servers: Array<{ name: string; url: string | null }> };
      return servers.filter((s) => (s.url ?? "").includes("fake-registry")).length;
    };
    expect(await tasksServers()).toBe(0);
    const nova = await freshConnectAgent(ANA, w.ana, w.anaId, "Nova");
    cell = await startCell();
    chat = await openChat(browser, ANA, info, nova);
    const { page } = chat;
    const ASK = `conecta Tasks ${connectCall({ service: "Tasks" })}`;

    // The one public-list row is shown first (its host, namespace and "not reviewed"); nothing is installed yet.
    const [asked] = await say(page, cell, nova.id, ASK);
    expect(asked?.body).toEqual({ ok: true, outcome: "card_posted", service: "Tasks", card: "choice" });
    const card = connectCards(page).last();
    await cardIs(card, "choice");
    await expect(card.getByTestId("connect-card")).toContainText(connectText(ES, "which_service"));
    const row = chipOf(card, "Tasks");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("io.github.fake");
    await expect(row).toContainText("sin revisar");
    expect(await tasksServers()).toBe(0);
    await evidence(page, card, "0741-shared-which-service");

    // Tap 1 installs it for Ana alone and turns the same card into her sign-in, still saying "not reviewed".
    expect(await tapControl(page, row)).toBe(1);
    await cardIs(card, "sign_in");
    await expect(card.getByTestId("connect-audience")).toHaveText(connectText(ES, "audience_me"));
    await expect(card.getByTestId("connect-unreviewed")).toBeVisible();
    await expect(card.getByTestId("connect-source")).toHaveText(connectText(ES, "source_public_list"));
    expect(await tasksServers()).toBe(1);
    expect(await connectionStatus(w.ana, "Tasks")).toBe("not_connected");
    // T-07.41-23-02: Ben's own list never shows Ana's install.
    expect(await connectionStatus(w.ben, "Tasks")).toBeNull();
    await evidence(page, card, "0741-shared-registry-sign-in");

    // Tap 2: the sign-in at the service's own address, back in the chat, connected for her.
    expect(await tapControl(page, card.getByTestId("connect-sign-in"))).toBe(2);
    await backInChat(page, chat, nova.dmId, `fake-registry:${new URL(FAKE_URL).port}`);
    const done = connectCards(page).last();
    await cardIs(done, "receipt", "done");
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_me", { service: "Tasks" }),
    );
    await expect.poll(() => connectionStatus(w?.ana as APIRequestContext, "Tasks"), WAIT).toBe("connected");
    expect(await connectionStatus(w.ben, "Tasks")).toBeNull();
    await expectPlainWords(done);
    expect(tapsOn(page)).toBe(2);
    chat.nav.check();

    // The organization's switch off: Ben's same request offers only "Ask an admin" and installs nothing.
    await setRegistryInstalls(w.sam, false);
    const lumen = await freshConnectAgent(BEN, w.ben, w.benId, "Lumen");
    benChat = await openChat(browser, BEN, info, lumen);
    const [refused] = await say(benChat.page, cell, lumen.id, ASK);
    expect(refused?.body).toEqual({ ok: true, outcome: "card_posted", service: "Tasks", card: "choice" });
    const off = connectCards(benChat.page).last();
    await cardIs(off, "choice");
    await expect(off.getByTestId("connect-card")).toContainText(connectText(ES, "registry_off_ask_admin"));
    await expect(off.locator('button[data-testid^="connect-chip-"]')).toHaveText([
      connectText(ES, "ask_admin"),
    ]);
    expect(await tasksServers()).toBe(1);
    expect(await connectionStatus(w.ben, "Tasks")).toBeNull();
    await evidence(benChat.page, off, "0741-shared-registry-off");
    expect(tapsOn(benChat.page)).toBe(0);
    benChat.nav.check();
  } finally {
    if (w) await setRegistryInstalls(w.sam, true).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null, benChat?.context ?? null);
    await dispose(w);
  }
});

test("the key canary: a pasted key never shows in the page, storage or console, and only its own POST carries it", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  const KEY = `ocw-canary-${randomBytes(16).toString("hex")}`;
  const WRONG = `ocw-canary-${randomBytes(16).toString("hex")}`;
  try {
    w = await world();
    const SERVICE = "Ledgerly";
    await seedKeyedService(w.sam, SERVICE);
    expect(await fakeKeyedAccepts(null)).toEqual({ keySet: false, accepted: 0, rejected: 0 });
    await fakeKeyedAccepts(KEY);
    const nova = await freshConnectAgent(ANA, w.ana, w.anaId, "Nova");
    cell = await startCell();
    chat = await openChat(browser, ANA, info, nova);
    const { page } = chat;
    const consoleLines: string[] = [];
    page.on("console", (m) => consoleLines.push(m.text()));
    page.on("pageerror", (e) => consoleLines.push(String(e)));
    const sent: Array<{ method: string; url: string; body: string }> = [];
    page.on("request", (r) => sent.push({ method: r.method(), url: r.url(), body: r.postData() ?? "" }));

    const [asked] = await say(page, cell, nova.id, `conecta ${SERVICE} ${connectCall({ service: SERVICE })}`);
    expect(asked?.body).toEqual({ ok: true, outcome: "card_posted", service: SERVICE, card: "secret" });
    const card = connectCards(page).last();
    await cardIs(card, "secret");
    const field = card.getByTestId("connect-secret-field");
    await expect(field).toHaveAttribute("type", "password");
    // 07.41 review IN-08: browsers ignore "off" on password fields; "new-password" keeps saved passwords out.
    await expect(field).toHaveAttribute("autocomplete", "new-password");
    await expect(card.getByTestId("connect-secure-store")).toHaveText(connectText(ES, "secure_store"));
    await expect(card.getByTestId("connect-audience")).toHaveText(privateAudience(ES));
    await expect(card.getByTestId("connect-secret-submit")).toBeDisabled();
    await evidence(page, card, "0741-shared-secret");

    /** Nothing the browser keeps or shows holds either key; `posts` is how many POSTs to `/secret` carried each. */
    const sweep = async (posts: { key: number; wrong: number }) => {
      const html = await page.content();
      const values = await page.evaluate(() =>
        [...document.querySelectorAll("input, textarea")]
          .map((el) => (el as HTMLInputElement).value)
          .join("\n"),
      );
      const storage = await page.evaluate(() =>
        JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }]),
      );
      for (const canary of [KEY, WRONG]) {
        expect(html.includes(canary), "the key in the page").toBe(false);
        expect(values.includes(canary), "the key in an input").toBe(false);
        expect(storage.includes(canary), "the key in storage").toBe(false);
        expect(consoleLines.join("\n").includes(canary), "the key in the console").toBe(false);
      }
      for (const [canary, n] of [
        [KEY, posts.key],
        [WRONG, posts.wrong],
      ] as const) {
        const carrying = sent.filter((r) => r.url.includes(canary) || r.body.includes(canary));
        expect(carrying, "the requests that carried the key").toHaveLength(n);
        for (const r of carrying) {
          expect(r.method).toBe("POST");
          expect(new URL(r.url).pathname).toMatch(/^\/api\/v1\/connect\/[0-9a-f-]{36}\/secret$/u);
        }
      }
    };

    // A rejected key (keyboard only): typed in, Tab to Show, Tab to Connect, Enter. The field empties, says why, and
    // takes the focus again.
    await field.focus();
    await page.keyboard.insertText(WRONG);
    await page.keyboard.press("Tab");
    await expect(card.getByTestId("connect-secret-toggle")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(card.getByTestId("connect-secret-submit")).toBeFocused();
    countKeyTap(page);
    await page.keyboard.press("Enter");
    await expect(card.getByTestId("connect-error")).toHaveText(
      connectText(ES, "error_key_rejected", { service: SERVICE }),
      WAIT,
    );
    await expect(field).toHaveValue("");
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toBeFocused();
    await sweep({ key: 0, wrong: 1 });
    expect(await connectionStatus(w.ana, SERVICE)).not.toBe("connected");
    await evidence(page, card, "0741-shared-secret-rejected");

    // The right key, Enter in the field: the receipt, the field gone, the bot goes on.
    await field.focus();
    await page.keyboard.insertText(KEY);
    countKeyTap(page);
    await page.keyboard.press("Enter");
    await cardIs(card, "receipt", "done");
    await expect(card.getByTestId("connect-receipt")).toHaveText(
      connectText(ES, "receipt_me", { service: SERVICE }),
    );
    await expect(card.getByTestId("connect-secret-field")).toHaveCount(0);
    await expect.poll(() => connectionStatus(w?.ana as APIRequestContext, SERVICE), WAIT).toBe("connected");
    await expect(agentMessages(page, `Connected ${SERVICE}. Continuing.`).last()).toBeVisible(WAIT);
    await sweep({ key: 1, wrong: 1 });
    const counts = await fakeKeyedAccepts(KEY);
    expect(counts.accepted).toBeGreaterThanOrEqual(1);
    expect(counts.rejected).toBeGreaterThanOrEqual(1);
    await evidence(page, card, "0741-shared-secret-receipt");

    expect(tapsOn(page)).toBe(2);
    chat.nav.check();
  } finally {
    await fakeKeyedAccepts(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});

test("W4 on a team mailbox: the confirmation reads the effect, Tab reaches Cancel then the commit, Cancel changes nothing", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let chat: Chat | null = null;
  try {
    w = await world();
    const gmail: NotionServer = await seedSignInService(w.sam, "Gmail");
    await fakeSignsInAs("soporte@fake-mcp.test");
    await seedSharedMailbox(w.sam, { service: gmail, label: "soporte@", unit: w.soporte });
    await fakeSignsInAs(null);
    const atlas = await freshConnectAgent(SAM_ADMIN, w.sam, w.samId, "Atlas");
    cell = await startCell();
    chat = await openChat(browser, SAM_ADMIN, info, atlas);
    const { page } = chat;
    const from = cell.connectionsRequests.length;
    await send(
      page,
      `Dale acceso a Info al buzón soporte@ [[call ocw_connections ${JSON.stringify({
        action: "grant",
        service: "Gmail",
        account: "soporte@",
        for: { kind: "teams", names: ["Info"] },
        language: ES,
      })}]]`,
    );
    const asked = await nextConnections(cell, from, atlas.id);
    expect(asked.body, JSON.stringify(asked.body)).toMatchObject({
      ok: true,
      outcome: "card_posted",
      card: "confirm",
    });
    const card = connectCards(page).last();
    await cardIs(card, "confirm");
    await expect(card.getByTestId("connect-card")).toContainText(
      connectText(ES, "confirm_grant", { names: "Info", n: 1, label: "soporte@" }),
    );
    await evidence(page, card, "0741-shared-confirm");

    await card.getByTestId("connect-cancel").focus();
    await page.keyboard.press("Tab");
    await expect(card.getByTestId("connect-confirm-commit")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(card.getByTestId("connect-cancel")).toBeFocused();
    countKeyTap(page);
    await page.keyboard.press("Enter");
    await cardIs(card, "confirm", "cancelled");
    await expect(card.getByTestId("connect-state-line")).toHaveText(connectText(ES, "cancelled"));
    expect(teamsOf(await whoCanUse(w.sam, gmail.id), "soporte@")).toEqual(["Soporte"]);
    await expectPlainWords(card);

    expect(tapsOn(page)).toBe(1);
    chat.nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(cell, chat?.context ?? null);
    await dispose(w);
  }
});
