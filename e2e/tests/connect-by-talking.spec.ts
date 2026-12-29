import { randomUUID } from "node:crypto";
import { type APIRequestContext, type BrowserContext, expect } from "@playwright/test";
import { connectText } from "../../packages/contracts/src/connect-copy";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { agentMessages, send, startCell } from "../support/agent-section";
import { ANA } from "../support/approvals-notices";
import { addBot, waitBotReady } from "../support/automations";
import { FAKE_MCP_HOST, FAKE_URL, freshTeamBot, openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import {
  BEN,
  CONNECT_CARD,
  cardMessageId,
  connectCard,
  connectionStatus,
  expectConnected,
  freshConnectAgent,
  nextConnect,
  noSettingsNavigation,
  seedNotionCatalog,
  tapSignIn,
  tapsOn,
} from "../support/connect";
import { test } from "../support/keys-test";
import { captureReview } from "../support/layout";
import { ADMIN } from "./env";

/**
 * Phase 07.41 plan 10 (D-01, D-03, D-05, R-03; CC-10, CC-14; ROADMAP success criterion 1): "conecta mi Notion" in one
 * tap, end to end in a real browser against the real API, the fake cell and the fake OAuth MCP.
 *
 * Ana (a standard member) tells her personal agent `conecta mi Notion`; the fake cell calls `ocw_connect` exactly like
 * the plugin (a `[[call …]]` directive in her message). The API posts one `connect` card that only Ana can use. One tap
 * sends the whole page to the vendor (the fake auto-approves after dynamic client registration), the API's callback
 * saves the account for Ana alone and lands back in the same chat, the card turns into the receipt, and the bot's turn
 * continues ("Connected Notion. Continuing." from the fake cell's `connected` card action). Nothing goes through
 * Settings. In a team bot's channel thread, Ben (another reader) sees one read-only line, and his tap with Ana's hash
 * answers 404 (T-07.41-10-01).
 *
 * Screenshots go only to `OCW_E2E_SCREENSHOT_DIR` (`captureReview`), a private folder outside Git (T-07.41-10-02).
 */

// The API reaches the fake as `fake-mcp` through its egress guard (scripts/e2e-isolated.sh); the browser maps the same
// name, so the sign-in round trip sees one issuer.
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] } });
test.describe.configure({ mode: "serial" });

const SERVICE = "Notion";
const WAIT = { timeout: 30_000 };
/** What Ana types: the sentence, then the call the model would make (the fake cell runs the directive). */
const ASK = `conecta mi ${SERVICE} [[call ocw_connect ${JSON.stringify({ service: SERVICE, language: "es" })}]]`;

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

test("SC1: a member says “conecta mi Notion”, taps once, and is back in the chat with Notion connected for her alone", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake OAuth MCP) is set by scripts/e2e-isolated.sh").not.toBe("");
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  const ana = await apiAs(ANA);
  const cell = await startCell();
  let context: BrowserContext | null = null;
  try {
    await seedNotionCatalog(admin);
    const nova = await freshConnectAgent(ANA, ana, anaId, "Nova");
    expect(await connectionStatus(ana, SERVICE)).toBe("not_connected");

    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    const nav = noSettingsNavigation(page);
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    // 1-2. One sentence, one card: only Ana's sign-in, the audience always visible.
    const from = cell.connectRequests.length;
    await send(page, ASK);
    const asked = await nextConnect(cell, from, nova.id);
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.sent).toEqual({
      eventId: asked.eventId,
      agentId: nova.id,
      service: SERVICE,
      language: "es",
    });
    expect(asked.body).toEqual({ ok: true, outcome: "card_posted", service: SERVICE, card: "sign_in" });
    await expect(agentMessages(page, `Tool ocw_connect: Connect: card_posted ${SERVICE}`).last()).toBeVisible(
      WAIT,
    );

    const card = await connectCard(page);
    await expect(page.locator(CONNECT_CARD)).toHaveCount(1);
    const root = card.getByTestId("connect-card");
    await expect(root).toHaveAttribute("data-viewer", "asker");
    await expect(root).toHaveAttribute("data-widget", "sign_in");
    await expect(root).toHaveAttribute("data-state", "idle");
    const button = card.getByTestId("connect-sign-in");
    await expect(button).toHaveAccessibleName(connectText("es", "sign_in_cta", { service: SERVICE }));
    // A reviewed "me" card in a message also says what the personal agent may read (2a36b0a07).
    await expect(card.getByTestId("connect-audience")).toHaveText(
      `${connectText("es", "audience_me")}. ${connectText("es", "private_reads")}`,
    );
    await expect(card.locator("button")).toHaveCount(1);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-connect-sign-in-1440");

    // 3. One tap: the page goes to the vendor (auto-approves) and comes back through the API to the same chat.
    expect(await tapSignIn(page, SERVICE)).toBe(1);
    await expect
      .poll(() => nav.visited.some((u) => u.includes("/api/v1/connectors/oauth/callback?")), {
        ...WAIT,
        message: "the API's sign-in callback",
      })
      .toBe(true);
    expect(nav.visited.some((u) => u.startsWith(`http://${FAKE_MCP_HOST}/mcp-oauth/authorize?`))).toBe(true);
    await expect(page).toHaveURL(new RegExp(nova.dmId), WAIT);
    await expect(page.getByTestId("agent-chat-header")).toBeVisible(WAIT);

    // 4. The card is the receipt, and the bot's turn continued after the sign-in.
    const receipt = await expectConnected(page, SERVICE);
    await expect(page.locator(CONNECT_CARD)).toHaveCount(1);
    await expect(agentMessages(page, `Connected ${SERVICE}. Continuing.`).last()).toBeVisible(WAIT);

    // 5. 07.40's connections: Notion is connected for Ana, and for nobody else (the admin's own list says not).
    await expect.poll(() => connectionStatus(ana, SERVICE), WAIT).toBe("connected");
    expect(await connectionStatus(admin, SERVICE)).toBe("not_connected");
    // The bot asked once: no second connect call and no second card.
    expect(cell.connectRequests.slice(from).filter((r) => r.sent.agentId === nova.id)).toHaveLength(1);

    // 6. One tap, never through Settings.
    expect(tapsOn(page)).toBe(1);
    nav.check();

    // 8. The receipt passes the accessibility gate too.
    await receipt.scrollIntoViewIfNeeded();
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-connect-receipt-1440");
  } finally {
    await cell.stop();
    await closeAll(context);
    await ana.dispose();
    await admin.dispose();
  }
});

test("a team thread: Ben reads “Ana is connecting Notion.” with no button, and his tap with Ana's hash answers 404", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, ANA, "standard");
  await ensureMember(admin, BEN, "standard");
  const ana = await apiAs(ANA);
  const ben = await apiAs(BEN);
  const cell = await startCell();
  let context: BrowserContext | null = null;
  try {
    await seedNotionCatalog(admin);
    const soporte = await freshTeamBot(admin, "Soporte");
    const channelId = await channelWith(admin, [ana, ben], soporte);
    await waitBotReady(admin, soporte);

    const from = cell.connectRequests.length;
    const rootMessage = await postAs(ana, channelId, `@Soporte ${ASK}`, {
      mentions: [{ kind: "agent", id: soporte }],
    });
    const asked = await nextConnect(cell, from, soporte);
    expect(asked.body, JSON.stringify(asked.body)).toMatchObject({ ok: true, outcome: "card_posted" });

    // Ben reads the same thread: one read-only line, no button, no audience.
    const opened = await openAs(browser, BEN, info.project.name);
    context = opened.context;
    const page = opened.page;
    await page.goto(`${BASE_URL}/chat/${channelId}?thread=${rootMessage.id}`);
    const card = await connectCard(page);
    const root = card.getByTestId("connect-card");
    await expect(root).toHaveAttribute("data-viewer", "reader");
    await expect(card.getByTestId("connect-reader")).toHaveText(
      connectText("en", "reader_connecting", { name: ANA.name, service: SERVICE }),
    );
    await expect(card).toContainText(connectText("en", "read_only", { name: ANA.name }));
    await expect(card.getByTestId("connect-sign-in")).toHaveCount(0);
    await expect(card.getByTestId("connect-audience")).toHaveCount(0);
    await expect(root.locator("button")).toHaveCount(0);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-connect-reader-1440");

    // Ana's own view holds the request and its hash; Ben's holds neither, and Ben's tap with Ana's hash is a 404.
    const messageId = await cardMessageId(card);
    const anaView = (await (await ana.get(`/api/v1/cards/${messageId}`)).json()) as {
      connect?: { viewerIsAsker: boolean; requestId?: string; actionHash?: string };
    };
    expect(anaView.connect?.viewerIsAsker).toBe(true);
    const { requestId, actionHash } = anaView.connect ?? {};
    expect(requestId).toBeTruthy();
    expect(actionHash).toBeTruthy();
    const benRes = await ben.get(`/api/v1/cards/${messageId}`);
    expect(benRes.ok(), `Ben reads the card: ${benRes.status()}`).toBe(true);
    const benView = JSON.stringify(((await benRes.json()) as { connect?: unknown }).connect ?? null);
    expect(benView).toContain('"viewerIsAsker":false');
    expect(benView).not.toContain(String(requestId));
    expect(benView).not.toContain(String(actionHash));
    const tapped = await ben.post(`/api/v1/connect/${requestId}/sign-in`, { data: { actionHash } });
    expect(tapped.status(), await tapped.text()).toBe(404);
    // Nothing was connected for anyone by Ben's tap.
    expect(await connectionStatus(ben, SERVICE)).toBe("not_connected");
    expect(await connectionStatus(ana, SERVICE)).toBe("not_connected");
  } finally {
    await cell.stop();
    await closeAll(context);
    await ben.dispose();
    await ana.dispose();
    await admin.dispose();
  }
});

/** A new public channel named for this run, created by the admin, joined by `members`, with `botId` in it. */
async function channelWith(
  admin: APIRequestContext,
  members: APIRequestContext[],
  botId: string,
): Promise<string> {
  const name = `connect-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
  const res = await admin.post("/api/v1/channels", { data: { name, visibility: "public" } });
  expect(res.ok(), `create channel ${name}`).toBe(true);
  const { id } = (await res.json()) as { id: string };
  for (const m of members)
    expect((await m.post(`/api/v1/channels/${id}/join`)).ok(), `join ${name}`).toBe(true);
  await addBot(admin, id, botId);
  return id;
}
