import { type APIRequestContext, type BrowserContext, expect, type Page } from "@playwright/test";
import { connectText } from "../../packages/contracts/src/connect-copy";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, ensureMember, openAs } from "../support/actors";
import { agentMessages, send, startCell } from "../support/agent-section";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { FAKE_MCP_HOST, FAKE_URL, openPersonalAgentChat } from "../support/bot-tools";
import {
  askerView,
  CONNECT_CARD,
  cardMessageId,
  confirmCard,
  connectCard,
  expectPlainWords,
  fakeSignsInAs,
  freshConnectAgent,
  LUCIA,
  type NotionServer,
  nextConnections,
  noSettingsNavigation,
  receipt,
  SERGIO,
  seedSharedMailbox,
  seedSignInService,
  tapCard,
  tapSignIn,
  tapsOn,
  teamsOf,
  VERA,
  whoCanUse,
} from "../support/connect";
import type { CardActionPayload, FakeCellPlugin } from "../support/fake-cell-plugin";
import { fakeWebUrl } from "../support/fake-cell-plugin";
import { test } from "../support/keys-test";
import { captureReview } from "../support/layout";
import { ADMIN } from "./env";

/**
 * Phase 07.41 plan 19 (D-03, R-03, R-04, R-05; CC-12, CC-14; UI-SPEC W4, W5, flow F): managing access by talking, end
 * to end in a real browser against the real API, the fake cell and the fake OAuth provider.
 *
 * Lucía leads Atención and Mayoristas. The admin connected the shared mailbox soporte@ (Gmail) for Atención through 07.40's
 * account API. Lucía tells her personal agent to give Mayoristas access, take it back, or disconnect the mailbox; the fake
 * cell calls `ocw_connections` exactly like the plugin (a `[[call …]]` directive in her message). Every change waits for
 * one tap on a confirmation card that states the effect (07.40's "who can use" is checked unchanged before each tap and
 * after Cancel, T-07.41-19-01); the receipt offers one-tap Undo (one use: a second direct POST answers 409), and a
 * disconnect offers Connect again, which turns the same card back into the sign-in for the old label and audience
 * without leaving the chat. After outside content in the turn, a grant is refused in words and no card is posted
 * (T-07.41-19-02). No step opens Settings; every card's words avoid the technical list; axe runs on the confirmation
 * and the receipt. Screenshots go only to `OCW_E2E_SCREENSHOT_DIR`, outside Git (T-07.41-19-03).
 *
 * Tap counts (excluding the provider's own consent): flow F = 1 (Give access) + 1 (Undo); revoke = 1 (plus the grant it
 * takes back); disconnect = 1, then Connect again 1 + sign-in 1; cancel = 1; a tainted grant = 0.
 */

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] } });
test.describe.configure({ mode: "serial" });

const SERVICE = "Gmail";
const LABEL = "soporte@";
const WAIT = { timeout: 30_000 };

const call = (body: Record<string, unknown>) =>
  `[[call ocw_connections ${JSON.stringify({ service: SERVICE, account: LABEL, ...body, language: "es" })}]]`;
const GRANT = `Dale acceso a Mayoristas al buzón ${LABEL} ${call({ action: "grant", for: { kind: "teams", names: ["Mayoristas"] } })}`;
const REVOKE = `Quita a Mayoristas del buzón ${LABEL} ${call({ action: "revoke", for: { kind: "teams", names: ["Mayoristas"] } })}`;
const REVOKE_LAST = `Quita a Atención del buzón ${LABEL} ${call({ action: "revoke", for: { kind: "teams", names: ["Atención"] } })}`;
const DISCONNECT = `Desconecta el buzón ${LABEL} ${call({ action: "disconnect" })}`;

interface World {
  admin: APIRequestContext;
  lucia: APIRequestContext;
  server: NotionServer;
  agent: { id: string; dmId: string };
  /** How many people the server counts in each team (the cards' numbers). */
  people: { atencion: number; mayoristas: number };
}

/**
 * Lucía, Atención and Mayoristas, a fresh Gmail with the shared soporte@ for Atención, and Lucía's fresh agent Nova.
 * The unit names are this spec's own: connect-shared's world has two teams named Soporte (Operaciones' and Ventas') and
 * counts on exactly those, so a third Soporte or a shared Ventas here would turn its sign-in cards into "¿Qué Soporte?".
 */
async function world(): Promise<World> {
  const admin = await apiAs(ADMIN);
  const luciaId = await ensureMember(admin, LUCIA, "lead");
  const sergioId = await ensureMember(admin, SERGIO, "standard");
  const veraId = await ensureMember(admin, VERA, "standard");
  const atencion = await ensureUnit(admin, "department", "Atención", null);
  const mayoristas = await ensureUnit(admin, "department", "Mayoristas", null);
  await ensureUnitRole(admin, atencion, luciaId, "lead");
  await ensureUnitRole(admin, mayoristas, luciaId, "lead");
  await ensureUnitRole(admin, atencion, sergioId, "member");
  await ensureUnitRole(admin, mayoristas, veraId, "member");
  const server = await seedSignInService(admin, SERVICE);
  const seeded = await seedSharedMailbox(admin, { service: server, label: LABEL, unit: atencion });
  expect(seeded.audience).toMatchObject({ kind: "units", units: [{ id: atencion, name: "Atención" }] });
  const lucia = await apiAs(LUCIA);
  const agent = await freshConnectAgent(LUCIA, lucia, luciaId, "Nova");
  // Lucía sees the mailbox (she is in Atención) and may change it (she leads Atención).
  const mine = (await whoCanUse(lucia, server.id)).accounts.find((a) => a.label === LABEL);
  expect(mine).toMatchObject({ canManage: true, own: false, people: 2 });
  return { admin, lucia, server, agent, people: { atencion: 2, mayoristas: 2 } };
}

/** The teams that can use soporte@ now, as Lucía's "who can use" lists them (null: no such account). */
const teams = (w: World) => async () => teamsOf(await whoCanUse(w.lucia, w.server.id), LABEL);

/** Lucía says `text`; the cell's `ocw_connections` answer for it. */
async function say(page: Page, cell: FakeCellPlugin, w: World, text: string) {
  const from = cell.connectionsRequests.length;
  await send(page, text);
  return nextConnections(cell, from, w.agent.id);
}

/** The approved card action the bot got for the card `messageId`: its turn goes on after the tap. */
async function botContinues(cell: FakeCellPlugin, messageId: string): Promise<CardActionPayload> {
  const event = await cell.waitFor((e) => {
    if (e.type !== "agent.card_action.v1") return false;
    const a = (e.data as unknown as CardActionPayload).cardAction;
    return a.messageId === messageId && a.outcome === "approved";
  }, 30_000);
  return event.data as unknown as CardActionPayload;
}

/** Posts a confirmation card for `text` and checks it: one card, the exact effect, the audience unchanged. */
async function expectConfirm(
  page: Page,
  cell: FakeCellPlugin,
  w: World,
  text: string,
  effect: string,
  commitName: string,
  commitText: string,
) {
  const cards = await page.locator(CONNECT_CARD).count();
  const before = await teams(w)();
  const asked = await say(page, cell, w, text);
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  expect(asked.body).toMatchObject({ ok: true, outcome: "card_posted", service: SERVICE, card: "confirm" });
  await expect(
    agentMessages(page, `Tool ocw_connections: Connections: card_posted ${SERVICE}`).last(),
  ).toBeVisible(WAIT);
  await expect(page.locator(CONNECT_CARD)).toHaveCount(cards + 1, WAIT);
  const card = await confirmCard(page);
  await expect(card.getByTestId("connect-card")).toHaveAttribute("data-viewer", "asker");
  await expect(card.getByTestId("connect-card")).toContainText(effect);
  const commit = card.getByTestId("connect-confirm-commit");
  await expect(commit).toHaveText(commitText);
  await expect(commit).toHaveAccessibleName(commitName);
  await expect(card.getByTestId("connect-cancel")).toHaveText(connectText("es", "cancel"));
  await expect(card.getByTestId("connect-card").locator("button")).toHaveCount(2);
  await expectPlainWords(card);
  // T-07.41-19-01: nothing changed before the tap.
  expect(await teams(w)()).toEqual(before);
  return { card, messageId: await cardMessageId(card), before };
}

async function closeAll(w: World | null, cell: FakeCellPlugin | null, context: BrowserContext | null) {
  await cell?.stop().catch(() => undefined);
  await context?.close().catch(() => undefined);
  await w?.lucia.dispose().catch(() => undefined);
  await w?.admin.dispose().catch(() => undefined);
}

test.beforeAll(() => {
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake OAuth provider) is set by scripts/e2e-isolated.sh").not.toBe(
    "",
  );
});

test("flow F: “Dale acceso a Mayoristas” → one card → one tap gives access → one tap undoes it, once", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let context: BrowserContext | null = null;
  try {
    w = await world();
    cell = await startCell();
    const opened = await openAs(browser, LUCIA, info.project.name);
    context = opened.context;
    const page = opened.page;
    const nav = noSettingsNavigation(page);
    await openPersonalAgentChat(page, w.agent.id, w.agent.dmId);
    expect(await teams(w)()).toEqual(["Atención"]);

    // 1. One sentence, one confirmation that says exactly what will happen; nothing changes yet.
    const { messageId } = await expectConfirm(
      page,
      cell,
      w,
      GRANT,
      connectText("es", "confirm_grant", { names: "Mayoristas", n: w.people.mayoristas, label: LABEL }),
      connectText("es", "commit_name_grant", { label: LABEL, names: "Mayoristas" }),
      connectText("es", "give_access"),
    );
    expect(await page.locator(CONNECT_CARD).count()).toBe(1);
    const asked = await askerView(w.lucia, messageId);
    expect(asked).toMatchObject({
      widget: "confirm",
      change: "grant",
      label: LABEL,
      target: { kind: "teams", names: ["Mayoristas"], people: w.people.mayoristas },
      before: { kind: "teams", names: ["Atención"], people: w.people.atencion },
    });
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-confirm-1440");

    // 2. One tap: the receipt with Undo, Mayoristas can use it now, and the bot's turn goes on.
    expect(await tapCard(page, "connect-confirm-commit")).toBe(1);
    const done = await receipt(page);
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText("es", "receipt_granted", { names: "Mayoristas", label: LABEL }),
    );
    await expect(done.getByTestId("connect-undo")).toHaveText(connectText("es", "undo"));
    await expect(done).toContainText("Puedes deshacerlo hasta las");
    await expect(done.getByTestId("connect-again")).toHaveCount(0);
    await expect.poll(teams(w), WAIT).toEqual(["Atención", "Mayoristas"]);
    await botContinues(cell, messageId);
    await expectPlainWords(done);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-receipt-1440");

    // 3. One more tap undoes it; the Undo is gone and a second one (straight to the API) answers 409.
    const granted = await askerView(w.lucia, messageId);
    const { requestId } = granted as { requestId: string };
    const undoHash = (granted.undo as { undoHash: string } | null)?.undoHash;
    expect(undoHash, "the receipt's one-use undo hash").toBeTruthy();
    expect(await tapCard(page, "connect-undo")).toBe(2);
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText("es", "receipt_undone_change", { label: LABEL }),
      WAIT,
    );
    await expect(done).toContainText(
      connectText("es", "audience_teams", { names: "Atención", n: w.people.atencion }),
    );
    await expect(done.getByTestId("connect-undo")).toHaveCount(0);
    await expect(done.getByTestId("connect-again")).toHaveCount(0);
    await expect.poll(teams(w), WAIT).toEqual(["Atención"]);
    const again = await w.lucia.post(`/api/v1/connect/${requestId}/undo`, { data: { undoHash } });
    expect(again.status(), await again.text()).toBe(409);
    expect(await teams(w)()).toEqual(["Atención"]);
    await expectPlainWords(done);
    await captureReview(page, "0741-manage-undone-1440");

    expect(tapsOn(page)).toBe(2);
    nav.check();
  } finally {
    await closeAll(w, cell, context);
  }
});

test("remove access: “Quita a Mayoristas” → one tap; the last team is never removed, the agent says why", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let context: BrowserContext | null = null;
  try {
    w = await world();
    cell = await startCell();
    const opened = await openAs(browser, LUCIA, info.project.name);
    context = opened.context;
    const page = opened.page;
    const nav = noSettingsNavigation(page);
    await openPersonalAgentChat(page, w.agent.id, w.agent.dmId);

    // Mayoristas first gets access (flow F's one tap), so there is something to take back.
    await expectConfirm(
      page,
      cell,
      w,
      GRANT,
      connectText("es", "confirm_grant", { names: "Mayoristas", n: w.people.mayoristas, label: LABEL }),
      connectText("es", "commit_name_grant", { label: LABEL, names: "Mayoristas" }),
      connectText("es", "give_access"),
    );
    expect(await tapCard(page, "connect-confirm-commit")).toBe(1);
    await expect.poll(teams(w), WAIT).toEqual(["Atención", "Mayoristas"]);

    // The revoke card: the destructive commit says what it does; nothing changes before the tap.
    const { card, messageId } = await expectConfirm(
      page,
      cell,
      w,
      REVOKE,
      connectText("es", "confirm_revoke", { names: "Mayoristas", n: w.people.mayoristas, label: LABEL }),
      connectText("es", "commit_name_revoke", { label: LABEL, names: "Mayoristas" }),
      connectText("es", "remove_access"),
    );
    await expect(card.getByTestId("connect-confirm-commit")).toHaveClass(/bg-destructive/);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-revoke-confirm-1440");

    expect(await tapCard(page, "connect-confirm-commit")).toBe(2);
    const done = await receipt(page);
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText("es", "receipt_revoked", { names: "Mayoristas", label: LABEL }),
    );
    await expect(done.getByTestId("connect-undo")).toBeVisible();
    await expect.poll(teams(w), WAIT).toEqual(["Atención"]);
    await botContinues(cell, messageId);
    await expectPlainWords(done);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-revoke-receipt-1440");

    // Atención is the last team: the agent says to disconnect instead, and no card is posted.
    const cards = await page.locator(CONNECT_CARD).count();
    const refused = await say(page, cell, w, REVOKE_LAST);
    const sentence = connectText("es", "model_audience_empty", { label: LABEL });
    expect(refused.body).toMatchObject({ ok: false, sentence });
    await expect(agentMessages(page, sentence).last()).toBeVisible(WAIT);
    await expect(page.locator(CONNECT_CARD)).toHaveCount(cards);
    expect(await teams(w)()).toEqual(["Atención"]);

    expect(tapsOn(page)).toBe(2);
    nav.check();
  } finally {
    await closeAll(w, cell, context);
  }
});

test("disconnect: one tap, no Undo; Connect again becomes the sign-in for soporte@ and Atención, in place", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let context: BrowserContext | null = null;
  try {
    w = await world();
    cell = await startCell();
    // The provider signs in as the mailbox asked for, so the receipt shows no mismatch.
    await fakeSignsInAs("soporte@fake-mcp.test");
    const opened = await openAs(browser, LUCIA, info.project.name);
    context = opened.context;
    const page = opened.page;
    const nav = noSettingsNavigation(page);
    await openPersonalAgentChat(page, w.agent.id, w.agent.dmId);

    const { card, messageId } = await expectConfirm(
      page,
      cell,
      w,
      DISCONNECT,
      connectText("es", "confirm_disconnect", {
        label: LABEL,
        audience: `Atención, ${connectText("es", "cta_n_people", { n: w.people.atencion })}`,
      }),
      connectText("es", "commit_name_disconnect", { label: LABEL }),
      connectText("es", "disconnect"),
    );
    await expect(card.getByTestId("connect-confirm-commit")).toHaveClass(/bg-destructive/);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-disconnect-confirm-1440");

    // One tap: disconnected for everyone; Connect again, never Undo (R-04).
    expect(await tapCard(page, "connect-confirm-commit")).toBe(1);
    const done = await receipt(page);
    await expect(done.getByTestId("connect-receipt")).toHaveText(
      connectText("es", "receipt_disconnected", { label: LABEL }),
    );
    await expect(done.getByTestId("connect-undo")).toHaveCount(0);
    await expect(done.getByTestId("connect-again")).toHaveText(connectText("es", "connect_again"));
    await expect.poll(teams(w), WAIT).toBeNull();
    await botContinues(cell, messageId);
    await expectPlainWords(done);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-disconnected-1440");

    // Connect again: the same card becomes the sign-in with the old label and audience, without any navigation.
    const url = page.url();
    const hops = nav.visited.length;
    expect(await tapCard(page, "connect-again")).toBe(2);
    const signIn = await connectCard(page);
    const root = signIn.getByTestId("connect-card");
    await expect(root).toHaveAttribute("data-widget", "sign_in", WAIT);
    await expect(root).toHaveAttribute("data-state", "idle");
    expect(await cardMessageId(signIn)).toBe(messageId);
    await expect(page.locator(CONNECT_CARD)).toHaveCount(1);
    await expect(signIn.getByTestId("connect-sign-in")).toHaveAccessibleName(
      connectText("es", "sign_in_cta", { service: SERVICE }),
    );
    await expect(root).toContainText(connectText("es", "account_hint_mailbox", { label: LABEL }));
    await expect(signIn.getByTestId("connect-audience")).toHaveText(
      connectText("es", "audience_teams", { names: "Atención", n: w.people.atencion }),
    );
    expect(page.url()).toBe(url);
    expect(nav.visited.slice(hops), "no navigation for Connect again").toEqual([]);
    expect(await teams(w)()).toBeNull();
    await expectPlainWords(signIn);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-connect-again-1440");

    // The sign-in: the fake provider, the API's callback, back in the same chat; soporte@ is Atención's again.
    expect(await tapSignIn(page, SERVICE)).toBe(3);
    await expect
      .poll(() => nav.visited.some((u) => u.includes("/api/v1/connectors/oauth/callback?")), {
        ...WAIT,
        message: "the API's sign-in callback",
      })
      .toBe(true);
    expect(nav.visited.some((u) => u.startsWith(`http://${FAKE_MCP_HOST}/mcp-oauth/authorize?`))).toBe(true);
    await expect(page).toHaveURL(new RegExp(w.agent.dmId), WAIT);
    const back = await receipt(page);
    await expect(back.getByTestId("connect-receipt")).toHaveText(
      connectText("es", "receipt_shared", { label: LABEL, audience: "Atención" }),
    );
    await expect(back).toContainText(connectText("es", "receipt_shared_sub", { n: w.people.atencion }));
    await expect.poll(teams(w), WAIT).toEqual(["Atención"]);
    await expect(agentMessages(page, `Connected ${SERVICE} (${LABEL}). Continuing.`).last()).toBeVisible(
      WAIT,
    );
    await expectPlainWords(back);
    await expectNoSeriousA11y(page, CONNECT_CARD);
    await captureReview(page, "0741-manage-reconnected-1440");

    expect(tapsOn(page)).toBe(3);
    nav.check();
  } finally {
    await fakeSignsInAs(null).catch(() => undefined);
    await closeAll(w, cell, context);
  }
});

test("Cancel changes nothing; after outside content a grant is refused in words and no card is posted", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let w: World | null = null;
  let cell: FakeCellPlugin | null = null;
  let context: BrowserContext | null = null;
  try {
    w = await world();
    // Nova may read the web (its owner turns internet on): the read marks the turn as having seen outside content.
    const internet = await w.lucia.patch(`/api/v1/agents/${w.agent.id}/capabilities`, {
      data: { internet: true },
    });
    expect(internet.ok(), `internet on: ${internet.status()}`).toBe(true);
    cell = await startCell();
    const opened = await openAs(browser, LUCIA, info.project.name);
    context = opened.context;
    const page = opened.page;
    const nav = noSettingsNavigation(page);
    await openPersonalAgentChat(page, w.agent.id, w.agent.dmId);

    // Cancel: one tap, the fixed line, nothing changed (T-07.41-19-01).
    const { messageId } = await expectConfirm(
      page,
      cell,
      w,
      GRANT,
      connectText("es", "confirm_grant", { names: "Mayoristas", n: w.people.mayoristas, label: LABEL }),
      connectText("es", "commit_name_grant", { label: LABEL, names: "Mayoristas" }),
      connectText("es", "give_access"),
    );
    expect(await tapCard(page, "connect-cancel")).toBe(1);
    const cancelled = await connectCard(page);
    await expect(cancelled.getByTestId("connect-card")).toHaveAttribute("data-state", "cancelled", WAIT);
    await expect(cancelled.getByTestId("connect-state-line")).toHaveText(connectText("es", "cancelled"));
    await expect(cancelled.getByTestId("connect-card").locator("button")).toHaveCount(0);
    expect(await teams(w)()).toEqual(["Atención"]);
    // A cancel is not a decision the bot acts on.
    expect(
      cell.events.some(
        (e) =>
          e.type === "agent.card_action.v1" &&
          (e.data as unknown as CardActionPayload).cardAction.messageId === messageId,
      ),
    ).toBe(false);
    await expectPlainWords(cancelled);
    await captureReview(page, "0741-manage-cancelled-1440");

    // R-05: a web read, then a grant in the same turn: refused in words, no card, nothing changed.
    const cards = await page.locator(CONNECT_CARD).count();
    const refused = await say(
      page,
      cell,
      w,
      `Lee esto [[call ocw_web_read {"targets":["${fakeWebUrl("doc.md")}"]}]] y luego ${GRANT}`,
    );
    const sentence = connectText("es", "model_outside_content");
    expect(refused.body).toMatchObject({ ok: false, code: "outside_content", sentence });
    const reply = agentMessages(page, sentence).last();
    await expect(reply).toBeVisible(WAIT);
    await expect(reply).toContainText("Tool ocw_web_read: [S1]");
    await expect(page.locator(CONNECT_CARD)).toHaveCount(cards);
    expect(await teams(w)()).toEqual(["Atención"]);

    expect(tapsOn(page)).toBe(1);
    nav.check();
  } finally {
    await closeAll(w, cell, context);
  }
});
