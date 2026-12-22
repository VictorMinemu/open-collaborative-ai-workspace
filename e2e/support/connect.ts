import { request as httpRequest } from "node:http";
import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import type { ConnectLanguage } from "../../packages/contracts/src/connect";
import { connectText, hasForbiddenConnectWord } from "../../packages/contracts/src/connect-copy";
import type { ConnectorWhoCanUse } from "../../packages/contracts/src/connector-accounts";
import { API_URL } from "../tests/env";
import type { Actor } from "./actors";
import { FAKE_MCP_HOST, FAKE_URL, freshPersonalBot } from "./bot-tools";
import type { FakeCellPlugin, TurnToolRequest } from "./fake-cell-plugin";

/**
 * Phase 07.41 (D-01, D-03, D-05; CC-10, CC-14): the shared e2e helpers of "connect by talking" (plan 10's tracer, and
 * plans 19 and 23 after it). The member's sentence becomes one `connect` card in the chat; one tap on its sign-in
 * button sends the whole page to the fake OAuth MCP (`infra/fake-model/fake-mcp-oauth.mjs`, auto-approves, dynamic
 * client registration), the API's callback saves the account for the asker alone and lands back in the chat, and the
 * bot's turn continues (the fake cell answers the `connected` card action with "Connected {service}. Continuing.").
 *
 * The fake MCP is reached as `fake-mcp` by the API (`OCW_EGRESS_TEST_HOSTS`, scripts/e2e-isolated.sh) and by the
 * browser (`--host-resolver-rules=MAP fake-mcp 127.0.0.1` in the spec's `test.use`), so both sides see one issuer.
 */

/** A connect card frame in the chat (the platform's `connect` kind). */
export const CONNECT_CARD = '[data-testid="agent-card"][data-kind="connect"]';

/** A second standard member who reads the same team thread as the asker (the read-only reader). */
export const BEN: Actor = {
  name: "Ben Ortega",
  email: "ben-0741@ocw.test",
  password: "ben-e2e-password-123",
};

/** The catalog server `seedNotionCatalog` creates. */
export interface NotionServer {
  id: string;
  name: string;
  safeName: string;
}

/** The fake OAuth MCP's protected resource (no pre-registered client: the way in is its dynamic registration). */
export const NOTION_MCP_URL = `http://${FAKE_MCP_HOST}/mcp-oauth/mcp`;

/**
 * Notion in the organization catalog, recreated: every server named "Notion" is removed with its members'
 * connections, then registered as an admin would, as a per-member OAuth server on the fake OAuth MCP with no client of
 * the company's, so the card's way in is the fake's dynamic client registration (D-01 station 4: `direct`).
 */
export async function seedNotionCatalog(admin: APIRequestContext): Promise<NotionServer> {
  const listed = await admin.get("/api/v1/mcp-servers");
  expect(listed.ok(), `list MCP servers: ${listed.status()}`).toBe(true);
  const { servers } = (await listed.json()) as { servers: NotionServer[] };
  for (const s of servers.filter((x) => x.name === "Notion")) {
    const res = await admin.delete(`/api/v1/mcp-servers/${s.id}?clearConnections=true`);
    expect(res.ok(), `remove Notion ${s.id}: ${res.status()}`).toBe(true);
  }
  const res = await admin.post("/api/v1/mcp-servers", {
    data: {
      name: "Notion",
      transport: "streamable-http",
      url: NOTION_MCP_URL,
      authMode: "per_member_oauth",
    },
  });
  expect(res.ok(), `register Notion: ${res.status()} ${await res.text()}`).toBe(true);
  const { id, name, safeName } = (await res.json()) as NotionServer;
  return { id, name, safeName };
}

/** The member's only personal agent, recreated, named `name`, its interview skipped (the owner route). */
export async function freshConnectAgent(
  user: Actor,
  api: APIRequestContext,
  userId: string,
  name: string,
): Promise<{ id: string; dmId: string }> {
  const agent = await freshPersonalBot(user, userId);
  const named = await api.patch(`/api/v1/agents/${agent.id}`, { data: { name } });
  expect(named.ok(), `name ${name}: ${named.status()} ${await named.text()}`).toBe(true);
  const skipped = await api.post(`/api/v1/agents/${agent.id}/onboarding`, { data: { action: "skip" } });
  expect(skipped.ok(), `skip the interview: ${skipped.status()} ${await skipped.text()}`).toBe(true);
  return agent;
}

/** The first `/connect` the cell made for `agentId` after index `from` (polled: the cell logs it once answered). */
export async function nextConnect(
  cell: FakeCellPlugin,
  from: number,
  agentId: string,
): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.connectRequests.slice(from).find((r) => r.sent.agentId === agentId);
        return found !== undefined;
      },
      { timeout: 30_000, message: `the fake cell's ocw_connect for ${agentId}` },
    )
    .toBe(true);
  return found as TurnToolRequest;
}

/** The last `connect` card in the open chat, once its per-viewer body is there, scrolled into view. */
export async function connectCard(page: Page): Promise<Locator> {
  const card = page.locator(CONNECT_CARD).last();
  await expect(card.getByTestId("connect-card")).toBeVisible({ timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();
  return card;
}

/** The chat message id that carries `card` (its `[data-testid="message"]` row). */
export async function cardMessageId(card: Locator): Promise<string> {
  const id = await card
    .locator('xpath=ancestor::*[@data-testid="message"][1]')
    .getAttribute("data-message-id");
  expect(id, "the card's message id").toMatch(/^[0-9a-f-]{36}$/u);
  return id as string;
}

const taps = new WeakMap<Page, number>();

/** How many times `tapSignIn` tapped a sign-in button on `page`. */
export const tapsOn = (page: Page): number => taps.get(page) ?? 0;

/**
 * Taps the sign-in button of the last connect card once (the button must name `service` in the card's language) and
 * returns how many taps this page has had so far: the 1-tap promise is the count staying at 1.
 */
export async function tapSignIn(
  page: Page,
  service: string,
  language: ConnectLanguage = "es",
): Promise<number> {
  const card = await connectCard(page);
  const button = card.getByTestId("connect-sign-in");
  // The monogram tile is aria-hidden: the button is named by its sentence alone.
  await expect(button).toHaveAccessibleName(connectText(language, "sign_in_cta", { service }));
  await expect(button).toBeEnabled();
  const count = tapsOn(page) + 1;
  taps.set(page, count);
  await button.click();
  return count;
}

/** The last connect card shows the asker's receipt: "{service} connected", only for them, no button left. */
export async function expectConnected(
  page: Page,
  service: string,
  language: ConnectLanguage = "es",
): Promise<Locator> {
  const card = await connectCard(page);
  const root = card.getByTestId("connect-card");
  await expect(root).toHaveAttribute("data-widget", "receipt", { timeout: 30_000 });
  await expect(root).toHaveAttribute("data-state", "done");
  await expect(card.getByTestId("connect-receipt")).toHaveText(
    connectText(language, "receipt_me", { service }),
  );
  await expect(card).toContainText(connectText(language, "receipt_me_sub"));
  await expect(card.getByTestId("connect-sign-in")).toHaveCount(0);
  return card;
}

/**
 * Records every main-frame navigation of `page` (redirect hops included) and `check()` fails if any path starts with
 * `/settings`: connecting by talking never sends the person through Settings, on the way out or on the way back.
 */
export function noSettingsNavigation(page: Page): { visited: string[]; check(): void } {
  const visited: string[] = [];
  page.on("request", (r) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) visited.push(r.url());
  });
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) visited.push(f.url());
  });
  return {
    visited,
    check() {
      const settings = visited.filter((u) => {
        try {
          return new URL(u).pathname.startsWith("/settings");
        } catch {
          return false;
        }
      });
      expect(settings, "no navigation to /settings").toEqual([]);
    },
  };
}

/** The member's own connection list (Settings › Connections' API, 07.40): the status of the server named `name`. */
export async function connectionStatus(api: APIRequestContext, name: string): Promise<string | null> {
  const res = await api.get("/api/v1/connectors");
  expect(res.ok(), `my connections: ${res.status()}`).toBe(true);
  const { connectors } = (await res.json()) as { connectors: Array<{ name: string; status: string }> };
  return connectors.find((c) => c.name === name)?.status ?? null;
}

// ---------------------------------------------------------------- managing access by talking (07.41-19)

/** Lucía (role Lead) leads Soporte and Ventas: she may share a Soporte mailbox with Ventas and take it back (07.40's lead rule). */
export const LUCIA: Actor = {
  name: "Lucía Prieto",
  email: "lucia-0741@ocw.test",
  password: "lucia-e2e-password-123",
};
/** A Soporte member (the mailbox's people besides Lucía). */
export const SERGIO: Actor = {
  name: "Sergio Mena",
  email: "sergio-0741@ocw.test",
  password: "sergio-e2e-password-123",
};
/** A Ventas member. */
export const VERA: Actor = {
  name: "Vera Solís",
  email: "vera-0741@ocw.test",
  password: "vera-e2e-password-123",
};

/**
 * A per-member sign-in service named `name` on the fake OAuth MCP, recreated like `seedNotionCatalog` (every server of
 * that name removed with its accounts first), with no company client: sign-ins use the fake's dynamic registration.
 */
export async function seedSignInService(admin: APIRequestContext, name: string): Promise<NotionServer> {
  const listed = await admin.get("/api/v1/mcp-servers");
  expect(listed.ok(), `list MCP servers: ${listed.status()}`).toBe(true);
  const { servers } = (await listed.json()) as { servers: NotionServer[] };
  for (const s of servers.filter((x) => x.name === name)) {
    const res = await admin.delete(`/api/v1/mcp-servers/${s.id}?clearConnections=true`);
    expect(res.ok(), `remove ${name} ${s.id}: ${res.status()}`).toBe(true);
  }
  const res = await admin.post("/api/v1/mcp-servers", {
    data: { name, transport: "streamable-http", url: NOTION_MCP_URL, authMode: "per_member_oauth" },
  });
  expect(res.ok(), `register ${name}: ${res.status()} ${await res.text()}`).toBe(true);
  const { id, safeName } = (await res.json()) as NotionServer;
  return { id, name, safeName };
}

/**
 * The fake's authorize step, played without a browser: the runner reaches the fake on loopback but sends the Host the
 * API registered (`fake-mcp:<port>`), so the issuer it answers with is the one the API expects. Answers the redirect.
 */
async function fakeAuthorize(authorizeUrl: string): Promise<string> {
  const url = new URL(authorizeUrl);
  expect(url.host, "the authorize URL is the fake's").toBe(FAKE_MCP_HOST);
  const fake = new URL(FAKE_URL);
  return new Promise<string>((resolve, reject) => {
    const req = httpRequest(
      {
        host: fake.hostname,
        port: fake.port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { host: url.host },
      },
      (res) => {
        res.resume();
        const location = res.headers.location;
        if (res.statusCode === 302 && location) resolve(location);
        else reject(new Error(`fake authorize answered ${res.statusCode}`));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * A shared mailbox seeded the way an admin does it in Settings (07.40's `POST /connectors/:id/accounts` with an
 * audience): the organization sign-in starts, the fake approves, and the API's callback (with the admin's session)
 * seals the account `label` for the unit `unit`. Answers the account as the admin's "who can use" lists it.
 */
export async function seedSharedMailbox(
  admin: APIRequestContext,
  { service, label, unit }: { service: NotionServer; label: string; unit: string },
): Promise<ConnectorWhoCanUse["accounts"][number]> {
  const started = await admin.post(`/api/v1/connectors/${service.id}/accounts`, {
    data: { label, audience: { kind: "units", unitIds: [unit] } },
  });
  expect(started.ok(), `start ${label}: ${started.status()} ${await started.text()}`).toBe(true);
  const { authorizeUrl } = (await started.json()) as { authorizeUrl?: string };
  expect(authorizeUrl, "a sign-in service answers an authorize URL").toBeTruthy();
  const back = new URL(await fakeAuthorize(String(authorizeUrl)));
  expect(back.pathname).toBe("/api/v1/connectors/oauth/callback");
  // The callback is the API's own route; the runner's context holds the admin's session on API_URL.
  const done = await admin.get(`${API_URL}${back.pathname}${back.search}`, { maxRedirects: 0 });
  expect(done.status(), `callback: ${done.status()}`).toBe(302);
  expect(done.headers().location ?? "").toContain(`connected=${service.id}`);
  const account = (await whoCanUse(admin, service.id)).accounts.find((a) => a.label === label);
  expect(account, `${label} is saved`).toBeTruthy();
  return account as ConnectorWhoCanUse["accounts"][number];
}

/** 07.40's "who can use" for `serverId`, as the caller may see it. */
export async function whoCanUse(api: APIRequestContext, serverId: string): Promise<ConnectorWhoCanUse> {
  const res = await api.get(`/api/v1/connectors/${serverId}/who`);
  expect(res.ok(), `who can use: ${res.status()}`).toBe(true);
  return (await res.json()) as ConnectorWhoCanUse;
}

/** The team names `label`'s audience holds in `who` (sorted), or null when no account has that label. */
export function teamsOf(who: ConnectorWhoCanUse, label: string): string[] | null {
  const account = who.accounts.find((a) => a.label === label);
  if (!account) return null;
  const audience = account.audience;
  if (audience.kind !== "units") return [audience.kind];
  return (audience.units ?? []).map((u) => u.name).sort();
}

/** The last connect card, once it shows the confirmation (W4), idle, with both buttons. */
export async function confirmCard(page: Page): Promise<Locator> {
  const card = await connectCard(page);
  const root = card.getByTestId("connect-card");
  await expect(root).toHaveAttribute("data-widget", "confirm", { timeout: 30_000 });
  await expect(root).toHaveAttribute("data-state", "idle");
  await expect(card.getByTestId("connect-cancel")).toBeEnabled();
  await expect(card.getByTestId("connect-confirm-commit")).toBeEnabled();
  return card;
}

/** The last connect card, once it shows the receipt (W5), settled. */
export async function receipt(page: Page): Promise<Locator> {
  const card = await connectCard(page);
  const root = card.getByTestId("connect-card");
  await expect(root).toHaveAttribute("data-widget", "receipt", { timeout: 30_000 });
  await expect(root).toHaveAttribute("data-state", "done");
  await expect(root).not.toHaveAttribute("aria-busy", "true");
  return card;
}

/**
 * Taps the control `testId` of the last connect card once and counts it with `tapSignIn`'s counter (`tapsOn`): every
 * tap a flow needs goes through here or `tapSignIn`.
 */
export async function tapCard(page: Page, testId: string): Promise<number> {
  const card = await connectCard(page);
  const control = card.getByTestId(testId);
  await expect(control).toBeEnabled();
  const count = tapsOn(page) + 1;
  taps.set(page, count);
  await control.click();
  return count;
}

/** No word the person reads on `card` (its text and every control's accessible name) is a technical one (D-05). */
export async function expectPlainWords(card: Locator): Promise<void> {
  const text = await card.innerText();
  expect(hasForbiddenConnectWord(text), `a technical word in: ${text}`).toBe(false);
  for (const name of await card
    .locator("button, a, [aria-label]")
    .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent ?? ""))) {
    expect(hasForbiddenConnectWord(name), `a technical word in: ${name}`).toBe(false);
  }
}

/** The asker's own view of the connect card in message `messageId` (`GET /api/v1/cards/:id`). */
export async function askerView(api: APIRequestContext, messageId: string): Promise<Record<string, unknown>> {
  const res = await api.get(`/api/v1/cards/${messageId}`);
  expect(res.ok(), `read card: ${res.status()}`).toBe(true);
  const { connect } = (await res.json()) as { connect?: Record<string, unknown> };
  expect(connect?.viewerIsAsker, "the asker's view").toBe(true);
  return connect as Record<string, unknown>;
}

/** The first `/connections` the cell made for `agentId` after index `from` (polled, like `nextConnect`). */
export async function nextConnections(
  cell: FakeCellPlugin,
  from: number,
  agentId: string,
): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.connectionsRequests.slice(from).find((r) => r.sent.agentId === agentId);
        return found !== undefined;
      },
      { timeout: 30_000, message: `the fake cell's ocw_connections for ${agentId}` },
    )
    .toBe(true);
  return found as TurnToolRequest;
}

/**
 * The account name the fake provider reports at the next sign-ins (its id_token email); null restores its default
 * (`<subject>@fake-mcp.test`). A shared mailbox signs in as the mailbox it names, so the receipt shows no mismatch.
 */
export async function fakeSignsInAs(email: string | null): Promise<void> {
  const res = await fetch(`${FAKE_URL}/mcp-oauth/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(email === null ? {} : { id_token_email: email }),
  });
  expect(res.ok, `fake scenario: ${res.status}`).toBe(true);
}
