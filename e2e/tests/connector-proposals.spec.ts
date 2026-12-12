import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { exchange, reviewScreen, send, startCell } from "../support/agent-section";
import { ANA, inboxItem } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import {
  clearMcpServers,
  FAKE_MCP_HOST,
  FAKE_MCP_TOKEN,
  freshPersonalBot,
  openPersonalAgentChat,
} from "../support/bot-tools";
import { registryControl, SAM_ADMIN, samAdminApi } from "../support/connector-find";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * Connector proposals end to end (07.26-38; AGS4-05, AGS4-07; D-27, D-28, D-34, D-47, D-51, D-58, D-61). On the real
 * stack with the fake cell, the fake MCP and the fake MCP registry:
 *
 * - Ana (a standard member) proposes by URL from Settings › Connections: an http address and a local one are refused
 *   with their sentences, a public https address (the reserved `.example` name: never resolved, no outside network) is
 *   sent with a note and waits in My proposals. She also proposes from the `connector_offer` card her agent Nova posts
 *   for the fake registry's `fake` record, whose address is the fake MCP (a declared e2e test host).
 * - Sam (an admin) gets the `connector.proposed` notice and a Connector row in Approvals whose Review opens the review
 *   sheet in place; in Settings › MCP servers › Proposals he rejects one proposal with a reason that holds markup (Ana
 *   reads it as text), tests the card's proposal with a wrong header (refused) and with the fake MCP's token (its tools),
 *   and approves it with the proposed address pinned: Ana is told, her chat's card turns to Connect, and the wrong
 *   header value is in no audit row.
 * - Approvals shows a Profile row (Open) beside a Connector row (Review); Mia sees only her own proposals; Leo, an admin
 *   of another organization, sees none of this organization's.
 *
 * Every test seeds its own data. The 7 review screens are taken at 390 and 1440 in light and dark (`reviewScreen`:
 * axe, names, no sideways scroll, 44 px targets below 1024). Helpers stay in this file (the shared support files are
 * frozen after plan 17).
 */

const WAIT = { timeout: 20_000 };

/** A standard member who proposes one connector of her own (the other-member lens). */
const MIA: Actor = { name: "Mia Torres", email: "mia-0726@ocw.test", password: "mia-e2e-password-123" };
/** A member of this organization moved into a second organization as its admin (the other-organization lens). */
const LEO: Actor = { name: "Leo Park", email: "leo-0726@ocw.test", password: "leo-e2e-password-123" };

const LEDGER_HTTP = "http://mcp.ledger-0726.example/mcp";
const LOCAL = "https://localhost/mcp";
const LEDGER = "https://mcp.ledger-0726.example/mcp";
const INVOICES = "https://mcp.invoices-0726.example/mcp";
const STOCK = "https://mcp.stock-0726.example/mcp";
/** The fake registry's record whose remote is the fake MCP (infra/fake-model/fake-mcp-registry.mjs). */
const FAKE_RECORD = "io.github.ocw-e2e/fake-mcp";
const FAKE_MCP_URL = `http://${FAKE_MCP_HOST}/mcp`;
/** What Ana asks Nova; the fake cell's persona answers it with `ocw_connector_find {"query":"fake"}`. */
const FIND_ASK = "Connect me to the fake service, please";
const REJECT_REASON = "<b>Use the Holded connector</b> instead";
/** Why Approve stays closed until a passing test of these exact settings. */
const RUN_TEST_FIRST = "Run a test with these settings first.";

// ---------------------------------------------------------------- API views (the contracts' shapes, the fields read)

interface Proposal {
  id: string;
  url: string;
  host: string;
  note: string | null;
  source: "registry" | "directory" | "url";
  registryName: string | null;
  authHint:
    | { kind: "oauth"; host: string }
    | { kind: "none"; tools: number }
    | { kind: "unreachable" }
    | null;
  status: "pending" | "approved" | "rejected" | "withdrawn" | "expired";
  reason: string | null;
  serverId: string | null;
  conversationId: string | null;
  agentName: string | null;
}

interface AdminProposal extends Proposal {
  proposer: { id: string; name: string };
  approvalRequestId: string | null;
}

interface NoticeItem {
  id: string;
  kind: string;
  link: { kind: string; proposalId?: string; serverId?: string } | null;
}

// ---------------------------------------------------------------- spec-local helpers

/** The caller's own proposals (`GET /me/connector-proposals`). */
async function myProposals(api: APIRequestContext): Promise<Proposal[]> {
  const res = await api.get("/api/v1/me/connector-proposals");
  expect(res.ok(), `my proposals: ${res.status()}`).toBe(true);
  return ((await res.json()) as { proposals: Proposal[] }).proposals;
}

/** The admins' list (`GET /connector-proposals?status=`); without a status the pending and the recently decided. */
async function adminProposals(api: APIRequestContext, status?: Proposal["status"]): Promise<AdminProposal[]> {
  const res = await api.get(`/api/v1/connector-proposals${status ? `?status=${status}` : ""}`);
  expect(res.ok(), `admin proposals: ${res.status()}`).toBe(true);
  return ((await res.json()) as { proposals: AdminProposal[] }).proposals;
}

/** One proposal as an admin reads it (`GET /connector-proposals/:id`). */
async function adminProposal(api: APIRequestContext, id: string): Promise<AdminProposal> {
  const res = await api.get(`/api/v1/connector-proposals/${id}`);
  expect(res.ok(), `proposal ${id}: ${res.status()}`).toBe(true);
  return (await res.json()) as AdminProposal;
}

/** Withdraws every pending proposal of the caller, so `already_proposed` never comes from an earlier run. */
async function withdrawPending(api: APIRequestContext): Promise<void> {
  for (const p of (await myProposals(api)).filter((x) => x.status === "pending")) {
    const res = await api.post(`/api/v1/connector-proposals/${p.id}/withdraw`);
    expect(res.ok(), `withdraw ${p.id}: ${res.status()} ${await res.text()}`).toBe(true);
  }
}

/** A proposal by URL through the API (the route the Settings dialog calls); its id. */
async function proposeUrl(api: APIRequestContext, url: string, note?: string): Promise<Proposal> {
  const res = await api.post("/api/v1/connector-proposals", {
    data: { url, source: "url", ...(note ? { note } : {}) },
  });
  expect(res.ok(), `propose ${url}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as Proposal;
}

/** Waits until the caller's notices hold one of `kind` linking to `id` (a proposal, or a server for an approval). */
async function waitNotice(api: APIRequestContext, kind: string, id: string): Promise<NoticeItem> {
  let found: NoticeItem | undefined;
  await expect
    .poll(
      async () => {
        const res = await api.get("/api/v1/me/notices");
        expect(res.ok(), `notices: ${res.status()}`).toBe(true);
        const { items } = (await res.json()) as { items: NoticeItem[] };
        found = items.find((n) => n.kind === kind && (n.link?.proposalId === id || n.link?.serverId === id));
        return found !== undefined;
      },
      { ...WAIT, message: `a ${kind} notice for ${id}` },
    )
    .toBe(true);
  return found as NoticeItem;
}

/** The person's only personal agent, recreated, named, its interview skipped (the onboarding route's own `skip`). */
async function freshAgent(
  api: APIRequestContext,
  user: Actor,
  userId: string,
  name: string,
): Promise<{ id: string; dmId: string }> {
  const agent = await freshPersonalBot(user, userId);
  const named = await api.patch(`/api/v1/agents/${agent.id}`, { data: { name } });
  expect(named.ok(), `name ${name}: ${named.status()} ${await named.text()}`).toBe(true);
  const skipped = await api.post(`/api/v1/agents/${agent.id}/onboarding`, { data: { action: "skip" } });
  expect(skipped.ok(), `skip ${name}'s interview: ${skipped.status()} ${await skipped.text()}`).toBe(true);
  await waitBotReady(api, agent.id);
  return agent;
}

/**
 * Leo: invited here, then moved into a second organization of his own as its admin (html-preview-isolation.spec's
 * pattern, as the e2e superuser on the isolated database). Idempotent: once moved, he is left as he is.
 */
async function ensureOtherOrgAdmin(admin: APIRequestContext): Promise<void> {
  const res = await admin.get("/api/v1/members");
  expect(res.ok(), "list members").toBe(true);
  const members = ((await res.json()) as { members: Array<{ email: string | null }> }).members;
  const { rows } = await asSuperuser<{ id: string }>("select id from auth.user where email = $1", [
    LEO.email,
  ]);
  if (rows.length > 0 && !members.some((m) => m.email === LEO.email)) return;
  const leoId = await ensureMember(admin, LEO, "standard");
  const orgB = randomUUID();
  await asSuperuser("insert into auth.organization (id, name, slug) values ($1, 'Elsewhere 0726', $2)", [
    orgB,
    `elsewhere-0726-${orgB}`,
  ]);
  await asSuperuser("delete from auth.member where user_id = $1", [leoId]);
  await asSuperuser("delete from app.org_members where user_id = $1", [leoId]);
  await asSuperuser("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    leoId,
  ]);
  await asSuperuser(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Leo Park', 'admin')",
    [orgB, leoId],
  );
  await asSuperuser("delete from auth.session where user_id = $1", [leoId]);
}

/**
 * A browser context signed in through the login form, sized like the project. Unlike `openAs` it does not wait for a
 * channel: Leo's second organization has none.
 */
async function signInAnywhere(
  browser: Browser,
  user: Actor,
  project: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 15_000 });
  return { context, page };
}

/** One row of My proposals by the proposal's id. */
const myRow = (page: Page, id: string): Locator =>
  page.locator(`[data-testid="my-proposal"][data-proposal="${id}"]`);

/** One pending row of the Proposals tab by the proposal's id. */
const adminRow = (page: Page, id: string): Locator =>
  page.locator(`[data-testid="proposal-row"][data-proposal="${id}"]`);

/** Settings › Connections, waiting for "Missing a service?". */
async function openConnections(page: Page, query = ""): Promise<void> {
  await page.goto(`${BASE_URL}/settings/connections${query}`);
  await expect(page.getByRole("heading", { name: "Missing a service?" })).toBeVisible(WAIT);
}

/** Settings › MCP servers › Proposals, waiting for the list (or its empty state). */
async function openProposalsTab(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/settings/mcp-servers?tab=proposals`);
  await expect(page.getByTestId("mcp-tab-proposals")).toHaveAttribute("aria-selected", "true", WAIT);
  await expect(
    page
      .locator(
        '[data-testid="proposals-pending"], [data-testid="proposals-decided"], [data-testid="proposals-empty"]',
      )
      .first(),
  ).toBeVisible(WAIT);
}

/** Opens a pending proposal's review sheet from the Proposals tab and waits for its content. */
async function reviewFromTab(page: Page, id: string): Promise<Locator> {
  await adminRow(page, id).getByTestId("proposal-review").click();
  await expect(page).toHaveURL(new RegExp(`[?&]proposal=${id}(&|$)`));
  const sheet = page.getByTestId("proposal-sheet");
  await expect(sheet).toHaveAttribute("data-proposal", id);
  await expect(sheet.getByTestId("proposal-url")).toBeVisible(WAIT);
  return sheet;
}

/** The sentence the sheet shows for what discovery recorded (UI-SPEC § 7.4, hosts and counts only). */
function hintSentence(hint: NonNullable<Proposal["authHint"]>): string {
  if (hint.kind === "oauth") return `Asks for sign-in at ${hint.host} (OAuth).`;
  if (hint.kind === "none")
    return `Answers without sign-in and lists ${hint.tools} ${hint.tools === 1 ? "tool" : "tools"}.`;
  return "Couldn't reach it when it was proposed.";
}

/** Waits until discovery recorded what it saw (`authHint` no longer null) and answers the proposal. */
async function discovered(api: APIRequestContext, id: string): Promise<AdminProposal> {
  let p: AdminProposal | undefined;
  await expect
    .poll(
      async () => {
        p = await adminProposal(api, id);
        return p.authHint !== null;
      },
      { timeout: 30_000, message: `discovery of ${id}` },
    )
    .toBe(true);
  return p as AdminProposal;
}

// ---------------------------------------------------------------- the journeys

test.describe("connector proposals (07.26-38, D-27, D-28)", () => {
  let cell: FakeCellPlugin | null = null;
  const contexts: BrowserContext[] = [];

  test.beforeEach(async () => {
    cell = await startCell({
      // Ana asks in plain words; the persona looks the service up the way the plugin's tool does.
      toolCallsFor: (m) =>
        m.message.text.includes(FIND_ASK) ? [{ tool: "ocw_connector_find", args: { query: "fake" } }] : [],
    });
  });

  test.afterEach(async () => {
    for (const c of contexts.splice(0)) await c.close();
    await cell?.stop();
    cell = null;
  });

  test("a member proposes by URL and from a card, an admin rejects one, tests and approves another, and the proposer is told", async ({
    browser,
  }, info) => {
    test.setTimeout(600_000);
    const project = info.project.name;
    const desktop = project !== "mobile";
    const started = new Date();
    const wrong = `wrong-${randomUUID().slice(0, 12)}`;

    // ---- setup: the people, an empty catalog, no pending proposal from an earlier run, a healthy fake registry
    const admin = await apiAs(ADMIN);
    const anaId = await ensureMember(admin, ANA, "standard");
    await ensureMember(admin, MIA, "standard");
    await admin.dispose();
    const { samAdmin: sam, samAdminId } = await samAdminApi();
    const ana = await apiAs(ANA);
    const mia = await apiAs(MIA);
    await clearMcpServers(sam);
    await withdrawPending(ana);
    await withdrawPending(mia);
    await registryControl({ reset: true });
    const nova = await freshAgent(ana, ANA, anaId, "Nova");
    const samAgent = await freshAgent(sam, SAM_ADMIN, samAdminId, "Atlas");

    const a = await openAs(browser, ANA, project);
    contexts.push(a.context);
    const anaPage = a.page;

    // ---- (a) Settings › Connections › Propose a connector: http refused, local refused, a public https address sent
    await openConnections(anaPage);
    await anaPage.getByTestId("propose-connector-button").click();
    const dialog = anaPage.getByTestId("propose-dialog");
    await expect(dialog.getByRole("heading", { name: "Propose a connector" })).toBeVisible();
    await dialog.getByTestId("propose-url").fill(LEDGER_HTTP);
    await dialog.getByTestId("propose-send").click();
    await expect(dialog.getByText("Enter an https address, like https://mcp.example.com/mcp.")).toBeVisible();
    await expect(dialog.getByTestId("propose-url")).toHaveAttribute("aria-invalid", "true");
    await reviewScreen(anaPage, "0726-propose-dialog", { touch: '[data-testid="propose-dialog"]' });

    await dialog.getByTestId("propose-url").fill(LOCAL);
    await dialog.getByTestId("propose-send").click();
    const refusal = dialog.getByTestId("propose-error");
    await expect(refusal).toHaveAttribute("data-code", "url_not_allowed", WAIT);
    await expect(refusal).toHaveText(
      "This address can't be used. Private, local and addresses with a password aren't allowed.",
    );
    expect(
      (await myProposals(ana)).filter((p) => p.status === "pending"),
      "a refusal stores nothing",
    ).toEqual([]);

    await dialog.getByTestId("propose-url").fill(LEDGER);
    await dialog.getByTestId("propose-note").fill("We keep the ledger there.");
    await dialog.getByTestId("propose-send").click();
    await expect(anaPage.getByText("Proposal sent to your admins.")).toBeVisible(WAIT);
    await expect(dialog).toBeHidden();
    const ledger = (await myProposals(ana)).find((p) => p.url === LEDGER && p.status === "pending");
    expect(ledger, "the ledger proposal").toBeTruthy();
    const ledgerId = (ledger as Proposal).id;
    expect(ledger?.source).toBe("url");
    const ledgerRow = myRow(anaPage, ledgerId);
    await expect(ledgerRow).toHaveAttribute("data-status", "pending", WAIT);
    await expect(ledgerRow).toContainText("Waiting for review");
    await expect(ledgerRow).toContainText("from Settings");
    await expect(ledgerRow).toContainText("mcp.ledger-0726.example");

    await anaPage.getByTestId("propose-connector-button").click();
    await dialog.getByTestId("propose-url").fill(INVOICES);
    await dialog.getByTestId("propose-send").click();
    await expect(dialog).toBeHidden(WAIT);
    const invoicesId = (await myProposals(ana)).find((p) => p.url === INVOICES && p.status === "pending")?.id;
    expect(invoicesId, "the invoices proposal").toBeTruthy();
    await expect(myRow(anaPage, invoicesId as string)).toHaveAttribute("data-status", "pending", WAIT);

    const stock = await proposeUrl(mia, STOCK, "We count stock by hand.");
    expect(stock.status).toBe("pending");

    // ---- (b) from a card: Nova finds the fake registry's `fake` service; Ana picks the candidate and proposes it
    await openPersonalAgentChat(anaPage, nova.id, nova.dmId);
    await send(anaPage, FIND_ASK);
    const card = anaPage.locator('[data-kind="connector_offer"]').last().getByTestId("connector-offer");
    await expect(card).toBeVisible(WAIT);
    await expect(card).toHaveAttribute("data-variant", "propose");
    await expect(card).toHaveAttribute("data-state", "ready");
    // Registry-only matches (the API caches the registry search, so the candidates' source is the proof): none is
    // chosen for her, so Propose waits for her pick.
    await expect(card.getByTestId("connector-pick")).toHaveText("Pick the server you mean.");
    await expect(card.getByTestId("connector-propose")).toBeDisabled();
    const candidate = card.getByTestId("connector-candidate").filter({ hasText: FAKE_RECORD });
    await expect(candidate).toHaveAttribute("data-source", "registry");
    await candidate.getByRole("radio").check();
    await card.getByTestId("connector-propose").click();
    await expect(dialog.getByRole("heading", { name: /^Propose .+ to your admins$/ })).toBeVisible();
    await expect(dialog.getByTestId("propose-summary")).toContainText(FAKE_RECORD);
    await dialog.getByTestId("propose-note").fill("Nova needs it for the demo notes.");
    await dialog.getByTestId("propose-send").click();
    await expect(anaPage.getByText("Proposal sent to your admins.")).toBeVisible(WAIT);
    await expect(card).toHaveAttribute("data-state", "proposed", WAIT);
    const fromCard = (await myProposals(ana)).find((p) => p.status === "pending" && p.source === "registry");
    expect(fromCard, "the card's proposal").toBeTruthy();
    const cardId = (fromCard as Proposal).id;
    expect(fromCard?.url, "the card's candidate address, exactly").toBe(FAKE_MCP_URL);
    expect(fromCard?.registryName).toBe(FAKE_RECORD);
    expect(fromCard?.agentName).toBe("Nova");
    expect(fromCard?.conversationId).toBe(nova.dmId);

    // ---- (c) Sam: the notice, the Connector row in Approvals and its review sheet in place
    const proposedNotice = await waitNotice(sam, "connector.proposed", cardId);
    const cardAdmin = await discovered(sam, cardId);
    expect(cardAdmin.proposer.name).toBe(ANA.name);
    expect(cardAdmin.approvalRequestId, "the proposal's Approvals request").toBeTruthy();

    const s = await openAs(browser, SAM_ADMIN, project);
    contexts.push(s.context);
    const samPage = s.page;
    await samPage.goto(`${BASE_URL}/agent/notices`);
    await expect(
      samPage.locator(`[data-testid="notice-row"][data-id="${proposedNotice.id}"]`),
    ).toHaveAttribute("data-kind", "connector.proposed", WAIT);

    await samPage.goto(`${BASE_URL}/agent/approvals`);
    const connectorItem = inboxItem(samPage, cardAdmin.approvalRequestId as string);
    await expect(connectorItem).toBeVisible(WAIT);
    await expect(connectorItem).toContainText("Connector");
    await expect(connectorItem).toContainText(`Add ${cardAdmin.host}?`);
    await expect(connectorItem).toContainText(`Proposed by ${ANA.name}`);
    await connectorItem.getByTestId("approval-item-review").click();
    const inPlace = samPage.getByTestId("proposal-sheet");
    await expect(inPlace).toHaveAttribute("data-proposal", cardId, WAIT);
    await expect(inPlace.getByTestId("proposal-url")).toHaveValue(FAKE_MCP_URL);
    await expect(samPage).toHaveURL(`${BASE_URL}/agent/approvals`);
    await samPage.keyboard.press("Escape");
    await expect(inPlace).toBeHidden();

    // ---- (d) reject the first Settings proposal with a reason that holds markup
    await openProposalsTab(samPage);
    let sheet = await reviewFromTab(samPage, ledgerId);
    await sheet.getByTestId("proposal-reject").click();
    const rejectDialog = samPage.getByTestId("proposal-reject-dialog");
    await expect(rejectDialog.getByRole("heading", { name: "Reject this proposal?" })).toBeVisible();
    await rejectDialog.getByTestId("proposal-reject-reason").fill(REJECT_REASON);
    await rejectDialog.getByTestId("proposal-reject-confirm").click();
    await expect(samPage.getByText(`Proposal rejected. ${ANA.name} was told.`)).toBeVisible(WAIT);
    await expect(sheet).toBeHidden(WAIT);
    await waitNotice(ana, "connector.rejected", ledgerId);

    await openConnections(anaPage);
    await expect(ledgerRow).toHaveAttribute("data-status", "rejected", WAIT);
    await expect(ledgerRow).toContainText("Not approved");
    // The reason is the proposer's to read as text: the characters `<b>` show, no element is made of them.
    await expect(ledgerRow).toContainText(REJECT_REASON);
    await expect(ledgerRow.locator("b")).toHaveCount(0);

    // ---- (e) the Proposals tab: pending rows, and the Decided group with the rejection
    await openProposalsTab(samPage);
    for (const id of [invoicesId as string, stock.id, cardId]) {
      await expect(adminRow(samPage, id)).toHaveAttribute("data-status", "pending", WAIT);
    }
    await expect(adminRow(samPage, ledgerId)).toHaveCount(0);
    const decidedLedger = samPage
      .getByTestId("proposals-decided")
      .getByTestId("proposal-decided")
      .filter({ hasText: "mcp.ledger-0726.example" })
      .first();
    await expect(decidedLedger).toHaveAttribute("data-status", "rejected");
    await expect(decidedLedger).toContainText(`Rejected by ${SAM_ADMIN.name}`);
    await expect(adminRow(samPage, invoicesId as string).getByTestId("proposal-source")).toHaveText(
      "From a URL",
    );
    await expect(adminRow(samPage, cardId).getByTestId("proposal-source")).toHaveText("Not reviewed");

    // ---- (f) review the card's proposal: address pinned, source, discovery hint, auth cards, Approve closed
    sheet = await reviewFromTab(samPage, cardId);
    const url = sheet.getByTestId("proposal-url");
    await expect(url).toHaveValue(FAKE_MCP_URL);
    await expect(url).toHaveAttribute("readonly", "");
    await expect(sheet.getByText("Pinned. To use another address, add the server yourself.")).toBeVisible();
    await expect(sheet.getByTestId("proposal-source-detail")).toContainText("Not reviewed");
    await expect(sheet.getByTestId("proposal-source-detail")).toContainText(FAKE_RECORD);
    await expect(sheet.getByTestId("proposal-hint")).toHaveText(
      hintSentence(cardAdmin.authHint ?? { kind: "unreachable" }),
    );
    await expect(sheet.getByTestId("proposal-proposer")).toContainText(`${ANA.name} proposed it`);
    await expect(sheet.getByTestId("proposal-proposer")).toContainText("from a chat with Nova");
    await expect(sheet.getByTestId("mcp-auth-modes")).toBeVisible();
    const approve = sheet.getByTestId("proposal-approve");
    await expect(approve).toHaveAttribute("aria-disabled", "true");
    await expect(sheet.getByText(RUN_TEST_FIRST)).toBeVisible();
    await reviewScreen(samPage, "0726-proposal-review", { touch: '[data-testid="proposal-sheet"]' });

    // ---- (g) a test with a wrong header: refused, and Approve stays closed
    await sheet.getByTestId("mcp-auth-mode-org_secret").click();
    await sheet.getByTestId("proposal-add-header").click();
    await expect(sheet.getByTestId("proposal-header-name")).toHaveValue("Authorization");
    await sheet.getByTestId("proposal-header-value").fill(`Bearer ${wrong}`);
    await sheet.getByTestId("proposal-test").click();
    await expect(sheet.getByTestId("proposal-test-failed")).toHaveText(
      "The server refused these headers.",
      WAIT,
    );
    await expect(approve).toHaveAttribute("aria-disabled", "true");
    if (desktop) {
      // 1440: the Reject dialog over the failed test, closed again with its Cancel.
      await sheet.getByTestId("proposal-reject").click();
      await expect(rejectDialog).toBeVisible();
      await reviewScreen(samPage, "0726-proposal-test-failed", {
        touch: '[data-testid="proposal-reject-dialog"]',
      });
      await rejectDialog.getByRole("button", { name: "Cancel" }).click();
      await expect(rejectDialog).toBeHidden();
    } else {
      await sheet.getByTestId("proposal-test-failed").scrollIntoViewIfNeeded();
      await reviewScreen(samPage, "0726-proposal-test-failed", { touch: '[data-testid="proposal-sheet"]' });
    }

    // ---- (h) a test with the fake MCP's token: its tools and the freshness line; Approve (no confirm) adds it
    await sheet.getByTestId("proposal-header-value").fill(`Bearer ${FAKE_MCP_TOKEN}`);
    await expect(sheet.getByTestId("proposal-test-changed")).toBeVisible();
    await sheet.getByTestId("proposal-test").click();
    await expect(sheet.getByTestId("proposal-test-passed")).toContainText(/^Connected · \d+ tools?$/, WAIT);
    const panel = sheet.getByTestId("proposal-test-panel");
    await expect(panel).toContainText("echo");
    await expect(panel).toContainText("write_note");
    await expect(sheet.getByTestId("proposal-test-fresh")).toHaveText(
      /^Tested \d{2}:\d{2} · valid until \d{2}:\d{2}$/,
    );
    await expect(approve).toHaveAttribute("aria-disabled", "false");
    await expect(sheet.getByText(RUN_TEST_FIRST)).toHaveCount(0);
    // The screen shows the tools and the freshness line, not only the result's first row.
    await sheet.getByTestId("proposal-test-fresh").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await reviewScreen(samPage, "0726-proposal-tested", { touch: '[data-testid="proposal-sheet"]' });

    const serverName = (await sheet.getByTestId("proposal-name").inputValue()).trim();
    expect(serverName, "the sheet's prefilled name").not.toBe("");
    await approve.click();
    await expect(samPage.getByText(`${serverName} added. ${ANA.name} was told.`)).toBeVisible(WAIT);
    await expect(sheet).toBeHidden(WAIT);
    const listed = await sam.get("/api/v1/mcp-servers");
    expect(listed.ok()).toBe(true);
    const servers = (
      (await listed.json()) as { servers: Array<{ id: string; name: string; url: string | null }> }
    ).servers;
    const added = servers.find((x) => x.name === serverName);
    expect(added, "the approved server").toBeTruthy();
    expect(added?.url, "the server's address is the proposal's, exactly").toBe(fromCard?.url);
    const approvedNotice = await waitNotice(ana, "connector.approved", added?.id as string);
    expect(approvedNotice.link).toEqual({ kind: "connector", serverId: added?.id });
    expect((await adminProposal(sam, cardId)).status).toBe("approved");

    // The chat the proposal came from: its card reads Added with Connect.
    await openPersonalAgentChat(anaPage, nova.id, nova.dmId);
    const approvedCard = anaPage
      .locator('[data-testid="connector-offer"][data-variant="propose"]')
      .filter({ hasText: FAKE_RECORD })
      .last();
    await expect(approvedCard).toHaveAttribute("data-state", "approved", WAIT);
    await expect(approvedCard.getByTestId("connector-connect")).toBeVisible();
    await expect(approvedCard.getByTestId("connector-offer-line")).toContainText("Connect your own account.");

    // T-0726-38-I: the headers typed for a test are request-only; neither value reached an audit row.
    const leaked = await asSuperuser<{ n: number }>(
      "select count(*)::int as n from app.audit_events where occurred_at >= $1 and (metadata::text like $2 or metadata::text like $3)",
      [started, `%${wrong}%`, `%${FAKE_MCP_TOKEN}%`],
    );
    expect(leaked.rows[0]?.n, "audit rows holding a test header value").toBe(0);

    // ---- the review screens of Ana's list and Sam's tab, now with waiting, approved and rejected proposals
    await openConnections(anaPage, "?proposals=1");
    await expect(myRow(anaPage, cardId)).toHaveAttribute("data-status", "approved", WAIT);
    await expect(myRow(anaPage, cardId).getByRole("link", { name: "Connect" })).toBeVisible();
    await expect(myRow(anaPage, cardId)).toContainText("from your chat with Nova");
    await expect(myRow(anaPage, invoicesId as string)).toHaveAttribute("data-status", "pending");
    await expect(ledgerRow).toHaveAttribute("data-status", "rejected");
    await reviewScreen(anaPage, "0726-my-proposals", {
      touch: 'section[aria-labelledby="connections-propose-heading"]',
    });

    await openProposalsTab(samPage);
    await expect(samPage.getByTestId("proposal-row")).toHaveCount(2, WAIT);
    await expect(adminRow(samPage, invoicesId as string)).toBeVisible();
    await expect(adminRow(samPage, stock.id)).toBeVisible();
    await expect(
      samPage.getByTestId("proposal-decided").filter({ hasText: cardAdmin.host }).first(),
    ).toHaveAttribute("data-status", "approved");
    await reviewScreen(samPage, "0726-mcp-proposals", { touch: '[data-slot="tabs"]' });

    // ---- (i) Approvals with the new kinds: Sam's own agent proposes his profile (Open) beside a Connector (Review)
    const c = cell as FakeCellPlugin;
    const from = c.profileRequests.length;
    const profile = {
      sections: { whoYouAre: "Sam runs IT at the company.", goals: "Keep every tool tidy." },
    };
    await exchange(
      sam,
      samAgent.dmId,
      `Save my profile [[call ocw_profile_propose ${JSON.stringify(profile)}]]`,
    );
    await expect
      .poll(() => c.profileRequests.length, { ...WAIT, message: "ocw_profile_propose" })
      .toBeGreaterThan(from);
    const proposed = c.profileRequests[from];
    expect(proposed?.status, JSON.stringify(proposed?.body)).toBe(200);
    expect(proposed?.body?.ok, JSON.stringify(proposed?.body)).toBe(true);
    const profileApprovalId = String(proposed?.body?.approvalId);
    const profileMessageId = String(proposed?.body?.messageId);
    const inbox = await sam.get("/api/v1/approvals-inbox");
    expect(inbox.ok()).toBe(true);
    const items = (
      (await inbox.json()) as {
        items: Array<{
          type: string;
          approval?: { id: string; kind: string };
          pointer: { cardMessageId: string; route: string } | null;
        }>;
      }
    ).items;
    const profileItem = items.find((i) => i.approval?.id === profileApprovalId);
    expect(profileItem?.approval?.kind).toBe("memory.profile");
    expect(profileItem?.pointer?.cardMessageId, "Open goes to the card's message").toBe(profileMessageId);
    const invoicesRequest = (await adminProposal(sam, invoicesId as string)).approvalRequestId as string;
    expect(items.find((i) => i.approval?.id === invoicesRequest)?.approval?.kind).toBe("connector.add");

    await samPage.goto(`${BASE_URL}/agent/approvals`);
    const profileRow = inboxItem(samPage, profileApprovalId);
    await expect(profileRow).toContainText("Profile", WAIT);
    await expect(profileRow.getByTestId("approval-item-open")).toHaveAttribute(
      "href",
      profileItem?.pointer?.route as string,
    );
    const connectorRow = inboxItem(samPage, invoicesRequest);
    await expect(connectorRow).toContainText("Connector");
    await expect(connectorRow.getByTestId("approval-item-review")).toBeVisible();
    await reviewScreen(samPage, "0726-approvals-new-kinds");

    for (const api of [sam, ana, mia]) await api.dispose();
  });

  test("another member and another organization's admin see none of Ana's proposals", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const admin = await apiAs(ADMIN);
    await ensureMember(admin, ANA, "standard");
    await ensureMember(admin, MIA, "standard");
    await ensureOtherOrgAdmin(admin);
    await admin.dispose();
    const { samAdmin: sam } = await samAdminApi();
    const ana = await apiAs(ANA);
    const mia = await apiAs(MIA);
    const leo = await apiAs(LEO);
    const lens = `https://mcp.lens-${randomUUID().slice(0, 8)}.example/mcp`;
    const anas = await proposeUrl(ana, lens, "Only admins of this organization may read this.");
    const miaOwn = await proposeUrl(mia, `https://mcp.mia-${randomUUID().slice(0, 8)}.example/mcp`);
    try {
      // Mia: Ana's proposal does not exist for her, her list holds only hers, and the admins' list is not hers.
      expect((await mia.get(`/api/v1/connector-proposals/${anas.id}`)).status(), "Mia reads Ana's").toBe(404);
      const miaList = await myProposals(mia);
      expect(miaList.map((p) => p.id)).toContain(miaOwn.id);
      const anaIds = new Set((await myProposals(ana)).map((p) => p.id));
      expect(
        miaList.filter((p) => anaIds.has(p.id)),
        "Mia's list holds none of Ana's",
      ).toEqual([]);
      expect(
        (await mia.get("/api/v1/connector-proposals?status=pending")).status(),
        "Mia, admins' list",
      ).toBe(403);

      // Leo, an admin elsewhere: his organization's list is his, and none of this organization's is in it.
      const here = new Set((await adminProposals(sam)).map((p) => p.id));
      expect(here.has(anas.id)).toBe(true);
      const leoList = await leo.get("/api/v1/connector-proposals?status=pending");
      expect(leoList.status(), "Leo's own organization's list").toBe(200);
      const leoIds = ((await leoList.json()) as { proposals: Array<{ id: string }> }).proposals.map(
        (p) => p.id,
      );
      expect(
        leoIds.filter((id) => here.has(id)),
        "Leo reads none of this organization's",
      ).toEqual([]);
      expect((await leo.get(`/api/v1/connector-proposals/${anas.id}`)).status(), "Leo reads Ana's").toBe(404);

      const l = await signInAnywhere(browser, LEO, info.project.name);
      contexts.push(l.context);
      await l.page.goto(`${BASE_URL}/settings/mcp-servers?tab=proposals`);
      await expect(l.page.getByTestId("proposals-empty")).toBeVisible(WAIT);
      await expect(l.page.getByText("No proposals")).toBeVisible();
      await expect(l.page.getByTestId("proposal-row")).toHaveCount(0);
    } finally {
      for (const [api, id] of [
        [ana, anas.id],
        [mia, miaOwn.id],
      ] as const) {
        await api.post(`/api/v1/connector-proposals/${id}/withdraw`);
      }
      for (const api of [sam, ana, mia, leo]) await api.dispose();
    }
  });
});
