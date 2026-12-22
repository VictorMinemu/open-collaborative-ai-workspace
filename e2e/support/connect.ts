import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import type { ConnectLanguage } from "../../packages/contracts/src/connect";
import { connectText } from "../../packages/contracts/src/connect-copy";
import type { Actor } from "./actors";
import { FAKE_MCP_HOST, freshPersonalBot } from "./bot-tools";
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
