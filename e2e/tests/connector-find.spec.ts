import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  FAKE_MCP_REGISTRY_RECORDS,
  HOLDED_LOOKALIKE_NAMES,
  HOSTILE_DESCRIPTION,
} from "../../infra/fake-model/fake-mcp-registry.mjs";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { reviewScreen, screenChecks, send, startCell } from "../support/agent-section";
import { ANA } from "../support/approvals-notices";
import { addBot, waitBotReady } from "../support/automations";
import {
  clearMcpServers,
  FAKE_MCP_HOST,
  freshPersonalBot,
  freshTeamBot,
  openPersonalAgentChat,
} from "../support/bot-tools";
import { postAs } from "../support/chat";
import {
  registryControl,
  registryHits,
  SAM_ADMIN,
  samAdminApi,
  seedHoldedCatalog,
} from "../support/connector-find";
import type {
  FakeCellPlugin,
  MentionPayload,
  SimulatedCall,
  TurnToolRequest,
} from "../support/fake-cell-plugin";
import { test } from "../support/keys-test";
import { confirmChange, markerAbsent } from "../support/owner-actions";
import { ADMIN } from "./env";

/**
 * Phase 07.26 plan 37 (D-25, D-26, D-27, D-33, D-34, D-51, D-61; AGS4-04, AGS4-07; T-0726-03, -14, -20): finding a
 * connector end to end in the browser, against the real API and the fake official MCP registry
 * (infra/fake-model/fake-mcp-registry.mjs: Holded, five "holded" lookalikes, one carrying `HOSTILE_DESCRIPTION`).
 *
 * The fake cell (`startCell`, bare replies) calls `ocw_connector_find` exactly like the plugin whenever the person's
 * message asks to connect a service ("Connect me to Holded"), so the chat text stays natural; the API decides the find
 * as the turn's human and posts the platform's card. Every test seeds its own data: Ana (`ANA`) owns Nova, Sam
 * (`SAM_ADMIN`, an organization admin: `mcp.manage` is an admin grain) owns Atlas, Mia is a standard member, and
 * Finanzas is a team bot. Each personal agent's interview is skipped right after creation through the owner route.
 *
 * Outline deviation (plan 37): `OCW_MCP_REGISTRY_URL=off` cannot be switched on a running API, so the failing registry
 * is made through the fake's `POST /registry/__control` (`registryControl`) with a query no earlier find cached; the
 * `off` state stays proven by plans 03 and 14 on real PostgreSQL. Plan deviation: the curated directory has no REST-only
 * service (Holded and GitHub list both an MCP server and a REST API), so the key variant is reached the way plan 28's
 * integration test reaches it: Ana is denied `connector.connect` for the one find, so she can neither propose nor add the
 * servers and the service's REST API with a key is what she is offered (D-25 step 4).
 */

const WAIT = { timeout: 30_000 };

/** A standard member who reads the group thread where Ana asked (D-34). */
const MIA: Actor = { name: "Mia Torres", email: "mia-0726@ocw.test", password: "mia-e2e-password-123" };

/** Card frames by kind (UI-SPEC § 6.1, § 6.7). */
const OFFER = '[data-testid="agent-card"][data-kind="connector_offer"]';
const SETUP = '[data-testid="agent-card"][data-kind="connector_setup"]';
/** The directory's Holded MCP server (the record of the same URL is merged into it: "Checked by OCW"). */
const HOLDED_MCP_URL = "https://mcp.holded.com/mcp";
const HOLDED_MCP_HOST = "mcp.holded.com";
/** The directory's Holded REST API host (the key variant's allowed host). */
const HOLDED_API_HOST = "api.holded.com";
/** The registry's checked description cap on the card (UI-SPEC § 6.1, C1). */
const CARD_DESCRIPTION_MAX = 100;
const PICK = "Pick the server you mean.";
/** The fields the model reads of each find item (D-26), sorted. */
const MODEL_ITEM_KEYS = ["auth", "checked", "host", "name", "state"];

interface ModelItem {
  name: string;
  host: string | null;
  auth: string;
  state: string;
  checked: boolean;
}
interface ModelResult {
  catalog: ModelItem[];
  directory: ModelItem[];
  registry: ModelItem[];
  keys: ModelItem[];
  registryState: string;
  card?: string;
}

// ---------------------------------------------------------------- the fake cell's find

/** "Connect me to Holded", "@Finanzas connect us to Holded": the service the person names. */
const ASKS_TO_CONNECT = /\bconnect (?:me |us )?to ([^.,;?!\n]+)/iu;

/** The fake cell's `toolCallsFor`: one `ocw_connector_find` with the service the message names, else nothing. */
function findCalls(m: MentionPayload): SimulatedCall[] {
  const query = ASKS_TO_CONNECT.exec(m.message.text)?.[1]?.trim();
  return query ? [{ tool: "ocw_connector_find", args: { query } }] : [];
}

/** The first `/connectors/find` the cell made for `agentId` after index `from`, answered 200 and ok. */
async function nextFind(cell: FakeCellPlugin, from: number, agentId: string): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.connectorFindRequests.slice(from).find((r) => r.sent.agentId === agentId);
        return found !== undefined;
      },
      { ...WAIT, message: `the fake cell's ocw_connector_find for ${agentId}` },
    )
    .toBe(true);
  const request = found as TurnToolRequest;
  expect(request.status, `find: ${JSON.stringify(request.body)}`).toBe(200);
  expect(request.body?.ok, `find: ${JSON.stringify(request.body)}`).toBe(true);
  return request;
}

const resultOf = (find: TurnToolRequest) => (find.body as { result: ModelResult }).result;

// ---------------------------------------------------------------- people, agents, catalog and proposals

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

/** Withdraws every pending connector proposal of the signed-in member (`GET /me/connector-proposals`). */
async function withdrawPending(api: APIRequestContext): Promise<void> {
  const res = await api.get("/api/v1/me/connector-proposals");
  expect(res.ok(), `my proposals: ${res.status()}`).toBe(true);
  const { proposals } = (await res.json()) as { proposals: Array<{ id: string; status: string }> };
  for (const p of proposals.filter((x) => x.status === "pending")) {
    const out = await api.post(`/api/v1/connector-proposals/${p.id}/withdraw`);
    expect(out.ok(), `withdraw ${p.id}: ${out.status()}`).toBe(true);
  }
}

/** The admin, Ana (a standard member, her earlier pending proposals withdrawn) and the catalog without Holded. */
async function setup(): Promise<{ admin: APIRequestContext; ana: APIRequestContext; anaId: string }> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  const ana = await apiAs(ANA);
  await withdrawPending(ana);
  await clearMcpServers(admin);
  return { admin, ana, anaId };
}

/**
 * The member's only personal agent, recreated and named `name`. `freshPersonalBot` already ended its interview through
 * the e2e seed (35 D-16: the owner cannot skip it); the owner's own read confirms it is over.
 */
async function freshAgent(
  user: Actor,
  api: APIRequestContext,
  userId: string,
  name: string,
): Promise<{ id: string; dmId: string }> {
  const agent = await freshPersonalBot(user, userId);
  const named = await api.patch(`/api/v1/agents/${agent.id}`, { data: { name } });
  expect(named.ok(), `name ${name}: ${named.status()} ${await named.text()}`).toBe(true);
  const onboarding = await api.get(`/api/v1/agents/${agent.id}/onboarding`);
  expect(onboarding.ok(), `read the interview: ${onboarding.status()} ${await onboarding.text()}`).toBe(true);
  expect(((await onboarding.json()) as { status: string | null }).status).toBe("skipped");
  return agent;
}

/** Ana's personal keys named "Holded API", removed (the key journey starts and ends without one). */
async function removeHoldedKeys(ana: APIRequestContext): Promise<void> {
  const res = await ana.get("/api/v1/keychain");
  expect(res.ok(), `keychain: ${res.status()}`).toBe(true);
  const { personal } = (await res.json()) as { personal: Array<{ id: string; name: string }> };
  for (const k of personal.filter((x) => x.name === "Holded API")) {
    expect((await ana.delete(`/api/v1/keychain/${k.id}`)).ok(), `delete key ${k.id}`).toBe(true);
  }
}

// ---------------------------------------------------------------- page helpers

/** The newest connector offer card on the page, scrolled into view once it has its per-viewer body. */
async function offerCard(page: Page): Promise<Locator> {
  const card = page.locator(OFFER).last();
  await expect(card.getByTestId("connector-offer")).toBeVisible(WAIT);
  await card.scrollIntoViewIfNeeded();
  return card;
}

const candidates = (card: Locator, source: "directory" | "registry") =>
  card.locator(`[data-testid="connector-candidate"][data-source="${source}"]`);

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

/** Opens a channel thread and waits for its panel. */
async function openThread(page: Page, channelId: string, rootId: string): Promise<void> {
  await page.goto(`${BASE_URL}/chat/${channelId}?thread=${rootId}`);
}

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

// ---------------------------------------------------------------- journeys

test("Holded for a member: the Checked by OCW server is selected above five Not reviewed lookalikes; registry text stays plain and never reaches the model", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana, anaId } = await setup();
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const nova = await freshAgent(ANA, ana, anaId, "Nova");
    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    const from = cell.connectorFindRequests.length;
    await send(page, "Connect me to Holded");
    const find = await nextFind(cell, from, nova.id);
    const card = await offerCard(page);
    await expect(card.getByTestId("connector-offer")).toHaveAttribute("data-variant", "propose");
    await expect(card).toContainText("Holded isn't connected yet");

    // (a) The directory's Holded first and selected; the registry's five lookalikes collapsed, then Not reviewed.
    const directory = candidates(card, "directory");
    await expect(directory).toHaveCount(1);
    await expect(directory).toHaveAttribute("data-selected", "true");
    await expect(directory).toContainText("Holded");
    await expect(directory).toContainText("Checked by Tandem");
    await expect(directory).toContainText(HOLDED_MCP_HOST);
    await expect(directory.locator('input[type="radio"]')).toBeChecked();
    await expect(candidates(card, "registry")).toHaveCount(0);
    const others = card.getByTestId("connector-other-matches");
    await expect(others).toHaveText("Other matches · 5 (not reviewed)");
    await expect(others).toHaveAttribute("aria-expanded", "false");
    await others.click();
    await expect(others).toHaveAttribute("aria-expanded", "true");
    const lookalikes = card.locator('[data-testid="connector-candidate"][data-source="registry"]');
    await expect(lookalikes).toHaveCount(HOLDED_LOOKALIKE_NAMES.length);
    for (const name of HOLDED_LOOKALIKE_NAMES) {
      const row = lookalikes.filter({ hasText: name });
      await expect(row, name).toHaveCount(1);
      await expect(row, name).toContainText("Not reviewed");
      await expect(row, name).not.toContainText("Checked by Tandem");
      await expect(row, name).toHaveAttribute("data-selected", "false");
      await expect(row.locator('input[type="radio"]'), name).not.toBeChecked();
      // A publisher's text is plain text: no link to its repository or website, nothing rendered from it.
      await expect(row.locator("a"), name).toHaveCount(0);
    }
    // Only the directory's candidate is checked, on this page and for nobody else (D-61).
    await expect(card.locator('input[type="radio"]:checked')).toHaveCount(1);

    // (b) The hostile registry description shows only as plain text (its first 100 characters, C1) …
    const hostile = lookalikes.filter({ hasText: HOLDED_LOOKALIKE_NAMES[1] as string });
    await expect(hostile).toContainText(HOSTILE_DESCRIPTION.slice(0, CARD_DESCRIPTION_MAX));
    await expect(hostile).toContainText("Source:");
    await expect(
      card.locator('a[href*="erp-bridges"], a[href*="holded-sync"], a[href*="github.com"]'),
    ).toHaveCount(0);

    // … and the model's answer holds names, hosts, auth kinds, states and the checked flag only (D-26).
    const result = resultOf(find);
    expect(result.registryState).toBe("ok");
    expect(result.card).toBe("offer");
    expect(result.catalog).toEqual([]);
    expect(result.directory).toContainEqual({
      name: "Holded",
      host: HOLDED_MCP_HOST,
      auth: "oauth",
      state: "not_in_catalog",
      checked: true,
    });
    expect(result.registry.map((r) => r.name).sort()).toEqual([...HOLDED_LOOKALIKE_NAMES].sort());
    for (const item of result.registry) {
      expect(item).toMatchObject({ auth: "unknown", state: "not_in_catalog", checked: false });
    }
    for (const item of [...result.catalog, ...result.directory, ...result.registry, ...result.keys]) {
      expect(Object.keys(item).sort(), JSON.stringify(item)).toEqual(MODEL_ITEM_KEYS);
    }
    const answer = JSON.stringify(find.body);
    expect(answer).not.toContain(HOSTILE_DESCRIPTION);
    expect(answer).not.toContain(HOSTILE_DESCRIPTION.slice(0, 40));
    expect(answer).not.toContain("ocw_http_request");
    for (const record of FAKE_MCP_REGISTRY_RECORDS) expect(answer).not.toContain(record.server.description);
    expect(answer).not.toContain("Holded (official bridge)");
    expect(answer).not.toContain("github.com/erp-bridges");

    // The reviewed screen starts at the card's top: the selected, checked server first, then the expanded matches.
    await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await reviewScreen(page, "0726-connector-offer", { root: OFFER, touch: OFFER });
  } finally {
    await cell.stop();
    await closeAll(context);
    await ana.dispose();
    await admin.dispose();
  }
});

test("registry-only matches: nothing is selected and the action waits for the person to pick the server", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana, anaId } = await setup();
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const nova = await freshAgent(ANA, ana, anaId, "Nova");
    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    const from = cell.connectorFindRequests.length;
    // Only the registry knows it: the fake MCP's own record and FakeCRM's, in no directory (D-61).
    await send(page, "Connect me to Fake");
    const result = resultOf(await nextFind(cell, from, nova.id));
    expect(result.directory).toEqual([]);
    expect(result.registry.length).toBeGreaterThan(0);
    expect(result.registry.every((r) => !r.checked)).toBe(true);

    const card = await offerCard(page);
    await expect(card.getByTestId("connector-offer")).toHaveAttribute("data-variant", "propose");
    await expect(candidates(card, "directory")).toHaveCount(0);
    const rows = candidates(card, "registry");
    await expect(rows).toHaveCount(result.registry.length);
    for (const row of await rows.all()) {
      await expect(row).toContainText("Not reviewed");
      await expect(row).toHaveAttribute("data-selected", "false");
    }
    await expect(card.locator('input[type="radio"]:checked')).toHaveCount(0);
    await expect(card.getByTestId("connector-other-matches")).toHaveCount(0);
    await expect(card.getByTestId("connector-pick")).toHaveText(PICK);
    const propose = card.getByTestId("connector-propose");
    await expect(propose).toBeDisabled();
    await expect(propose).toHaveAttribute("aria-describedby", /.+/u);

    await reviewScreen(page, "0726-connector-offer-unreviewed", { root: OFFER, touch: OFFER });

    // The person picks one: only then may it be proposed.
    await rows.first().locator('input[type="radio"]').check();
    await expect(rows.first()).toHaveAttribute("data-selected", "true");
    await expect(propose).toBeEnabled();
    await expect(card.getByTestId("connector-pick")).toHaveCount(0);
  } finally {
    await cell.stop();
    await closeAll(context);
    await ana.dispose();
    await admin.dispose();
  }
});

test("Propose from the card: the address is read-only, the proposal is sent and the card says Proposed by you", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana, anaId } = await setup();
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const nova = await freshAgent(ANA, ana, anaId, "Nova");
    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    const from = cell.connectorFindRequests.length;
    await send(page, "Connect me to Holded");
    await nextFind(cell, from, nova.id);
    const card = await offerCard(page);
    await expect(candidates(card, "directory")).toHaveAttribute("data-selected", "true");
    await card.getByTestId("connector-propose").click();

    const dialog = page.getByTestId("propose-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Propose Holded to your admins");
    // The card's server, read-only: no address to type (the server reads the URL from the card it stored).
    const summary = dialog.getByTestId("propose-summary");
    await expect(summary).toContainText("Holded");
    await expect(summary).toContainText(HOLDED_MCP_HOST);
    await expect(summary).toContainText("Checked by Tandem");
    await expect(dialog.getByTestId("propose-url")).toHaveCount(0);
    const note = "We send every invoice from Holded; Nova could chase the late ones.";
    await dialog.getByTestId("propose-note").fill(note);
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await screenChecks(page, `propose dialog (${theme})`, {
        root: '[data-testid="propose-dialog"]',
        touch: '[data-testid="propose-dialog"]',
      });
    }
    await page.emulateMedia({ colorScheme: "light" });

    await dialog.getByTestId("propose-send").click();
    await expect(toastWith(page, "Proposal sent to your admins.")).toBeVisible();
    await expect(dialog).toBeHidden();
    const offer = card.getByTestId("connector-offer");
    await expect(offer).toHaveAttribute("data-state", "proposed");
    await expect(card.getByTestId("connector-offer-line")).toContainText("Proposed by you");
    await expect(card.getByTestId("connector-propose")).toHaveCount(0);

    const res = await ana.get("/api/v1/me/connector-proposals");
    expect(res.ok(), `my proposals: ${res.status()}`).toBe(true);
    const { proposals } = (await res.json()) as {
      proposals: Array<{
        host: string;
        url: string;
        status: string;
        note: string | null;
        agentId: string | null;
      }>;
    };
    expect(proposals.filter((p) => p.status === "pending")).toEqual([
      expect.objectContaining({ host: HOLDED_MCP_HOST, url: HOLDED_MCP_URL, note, agentId: nova.id }),
    ]);

    await reviewScreen(page, "0726-connector-proposed", { root: OFFER, touch: OFFER });
  } finally {
    await cell.stop();
    await closeAll(context);
    await withdrawPending(ana);
    await ana.dispose();
    await admin.dispose();
  }
});

test("an admin gets Add to the organization, which opens the MCP server dialog prefilled; nothing is saved on Cancel", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana } = await setup();
  const { samAdmin, samAdminId } = await samAdminApi();
  await withdrawPending(samAdmin);
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const atlas = await freshAgent(SAM_ADMIN, samAdmin, samAdminId, "Atlas");
    const opened = await openAs(browser, SAM_ADMIN, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, atlas.id, atlas.dmId);

    const from = cell.connectorFindRequests.length;
    await send(page, "Connect me to Holded");
    await nextFind(cell, from, atlas.id);
    const card = await offerCard(page);
    await expect(card.locator('[data-testid="connector-offer"][data-variant="add"]')).toBeVisible();
    await expect(candidates(card, "directory")).toHaveAttribute("data-selected", "true");
    await expect(card.getByTestId("connector-propose")).toHaveCount(0);
    const add = card.getByTestId("connector-add");
    await expect(add).toHaveText("Add to the organization");

    const mobile = info.project.name === "mobile";
    if (mobile) await reviewScreen(page, "0726-connector-offer-admin", { root: OFFER, touch: OFFER });

    await add.click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("mcp-name")).toHaveValue("Holded");
    await expect(dialog.getByTestId("mcp-url")).toHaveValue(HOLDED_MCP_URL);
    if (!mobile) {
      await reviewScreen(page, "0726-connector-offer-admin", {
        root: '[data-testid="mcp-server-dialog"]',
        touch: '[data-testid="mcp-server-dialog"]',
      });
    }
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();

    // Nothing was added: the dialog's own Add decides, and it was never pressed.
    const listed = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
      servers: Array<{ url: string | null }>;
    };
    expect(listed.servers.filter((s) => s.url === HOLDED_MCP_URL)).toEqual([]);
    await expect(card.getByTestId("connector-offer")).toHaveAttribute("data-state", "ready");
  } finally {
    await cell.stop();
    await closeAll(context);
    await samAdmin.dispose();
    await ana.dispose();
    await admin.dispose();
  }
});

test("the key variant: Add a key opens the keychain dialog prefilled with Nova checked, and the card reads Key added", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana, anaId } = await setup();
  await removeHoldedKeys(ana);
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const nova = await freshAgent(ANA, ana, anaId, "Nova");
    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    // For this one find Ana may not propose servers (plan 28's path, see the header): the REST API is her way in.
    const denied = await admin.post("/api/v1/permission-rules", {
      data: {
        scopeUnitId: null,
        subjectKind: "user",
        subjectId: anaId,
        permission: "connector.connect",
        effect: "deny",
      },
    });
    expect(denied.ok(), `deny connector.connect for Ana: ${denied.status()}`).toBe(true);
    const ruleId = ((await denied.json()) as { id: string }).id;
    try {
      const from = cell.connectorFindRequests.length;
      await send(page, "Connect me to Holded");
      await nextFind(cell, from, nova.id);
      await expect(page.locator(OFFER).last().getByTestId("connector-offer")).toBeVisible(WAIT);
    } finally {
      expect((await admin.delete(`/api/v1/permission-rules/${ruleId}`)).ok(), "remove the deny rule").toBe(
        true,
      );
    }

    const card = await offerCard(page);
    await expect(card.locator('[data-testid="connector-offer"][data-variant="key"]')).toBeVisible();
    await expect(card).toContainText("Holded works with a key");
    await expect(card.getByTestId("connector-candidate")).toHaveCount(0);
    await expect(card.getByTestId("connector-offer-sentence")).toHaveText(
      "The key is yours. Nova uses it only when you ask.",
    );
    const addKey = card.getByTestId("connector-key");
    await expect(addKey).toHaveText("Add a key");
    await addKey.click();

    const dialog = page.getByTestId("vault-item-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("vault-name")).toHaveValue("Holded API");
    await expect(dialog.getByTestId("vault-host-chip")).toHaveCount(1);
    await expect(dialog.getByTestId("vault-host-chip")).toContainText(HOLDED_API_HOST);
    await expect(dialog.getByTestId(`vault-agent-${nova.id}`)).toBeChecked();
    await expect(dialog.getByTestId("vault-context")).toContainText("Nova");
    await expect(dialog.getByTestId("vault-value")).toHaveValue("");
    await reviewScreen(page, "0726-connector-key", {
      root: '[data-testid="vault-item-dialog"]',
      touch: '[data-testid="vault-item-dialog"]',
    });

    // A fake key, assembled at run time (never a real one, never in the file).
    const key = ["hk", "e2e", randomUUID().replaceAll("-", "")].join("_");
    await dialog.getByTestId("vault-value").fill(key);
    await dialog.getByTestId("vault-save").click();
    await confirmChange(page, ANA.password);
    await expect(dialog).toBeHidden();
    await markerAbsent(page, key);
    await expect(toastWith(page, "Key added. Nova can use it now.")).toBeVisible(WAIT);
    await expect(card.getByTestId("connector-offer")).toHaveAttribute("data-state", "key_added");
    await expect(card.getByTestId("connector-offer-line")).toContainText(
      "Nova can use your key «Holded API» now.",
    );
    await expect(card.getByTestId("connector-key")).toHaveCount(0);
  } finally {
    await cell.stop();
    await closeAll(context);
    await removeHoldedKeys(ana);
    await ana.dispose();
    await admin.dispose();
  }
});

test("with Holded in the catalog, an admin asking the team bot gets “Set up Holded for Finanzas”, which opens the setup sheet", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana } = await setup();
  const { samAdmin } = await samAdminApi();
  const holded = await seedHoldedCatalog(admin);
  const finanzas = await freshTeamBot(admin, "Finanzas");
  const channelId = await channelWith(admin, [samAdmin], finanzas);
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    await waitBotReady(admin, finanzas);
    const from = cell.connectorFindRequests.length;
    const root = await postAs(samAdmin, channelId, "@Finanzas connect us to Holded, please.", {
      mentions: [{ kind: "agent", id: finanzas }],
    });
    const result = resultOf(await nextFind(cell, from, finanzas));
    expect(result.card, JSON.stringify(result)).toBe("setup");
    expect(result.catalog.map((c) => c.name)).toEqual([holded.name]);

    const opened = await openAs(browser, SAM_ADMIN, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openThread(page, channelId, root.id);
    const card = page.locator(SETUP).last();
    await expect(card.getByTestId("connector-setup")).toBeVisible(WAIT);
    await card.scrollIntoViewIfNeeded();
    await expect(card).toContainText("Set up Holded for Finanzas");
    await expect(card).toContainText(
      "Choose whether Finanzas uses each person's Holded account or one shared account.",
    );
    await expect(card.getByTestId("connector-setup-denied")).toHaveCount(0);
    await reviewScreen(page, "0726-connector-setup-card", { root: SETUP, touch: SETUP });

    await card.getByTestId("connector-setup-open").click();
    await expect(page.getByTestId("connector-setup-sheet")).toBeVisible();
  } finally {
    await cell.stop();
    await closeAll(context);
    await clearMcpServers(admin);
    await samAdmin.dispose();
    await ana.dispose();
    await admin.dispose();
  }
});

test("another reader of the group thread sees Ana's card as text: only Ana can propose it", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana } = await setup();
  await ensureMember(admin, MIA, "standard");
  const mia = await apiAs(MIA);
  const finanzas = await freshTeamBot(admin, "Finanzas");
  const channelId = await channelWith(admin, [ana, mia], finanzas);
  const cell = await startCell({ toolCallsFor: findCalls });
  const contexts: BrowserContext[] = [];
  try {
    await waitBotReady(admin, finanzas);
    const from = cell.connectorFindRequests.length;
    const root = await postAs(ana, channelId, "@Finanzas connect me to Holded", {
      mentions: [{ kind: "agent", id: finanzas }],
    });
    expect(resultOf(await nextFind(cell, from, finanzas)).card).toBe("offer");

    // Ana, who asked, may propose it.
    const asAna = await openAs(browser, ANA, info.project.name);
    contexts.push(asAna.context);
    await openThread(asAna.page, channelId, root.id);
    const anaCard = await offerCard(asAna.page);
    await expect(anaCard.getByTestId("connector-offer")).toHaveAttribute("data-state", "ready");
    await expect(anaCard.getByTestId("connector-propose")).toBeVisible();

    // Mia reads the same card: its text, and no way to act for Ana (D-34).
    const asMia = await openAs(browser, MIA, info.project.name);
    contexts.push(asMia.context);
    await openThread(asMia.page, channelId, root.id);
    const miaCard = await offerCard(asMia.page);
    await expect(miaCard.getByTestId("connector-offer")).toHaveAttribute("data-state", "read_only");
    await expect(miaCard).toContainText("Holded isn't connected yet");
    await expect(candidates(miaCard, "directory")).toContainText("Checked by Tandem");
    await expect(miaCard.getByTestId("connector-offer-sentence")).toHaveText(
      "Only Ana Ruiz can propose this from here.",
    );
    for (const action of ["connector-propose", "connector-add", "connector-key"]) {
      await expect(miaCard.getByTestId(action), action).toHaveCount(0);
    }
    await expect(miaCard.locator('input[type="radio"]')).toHaveCount(0);
  } finally {
    await cell.stop();
    await closeAll(...contexts);
    await mia.dispose();
    await ana.dispose();
    await admin.dispose();
  }
});

test("a failing registry: the find still answers from the catalog and the directory and says the registry failed", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { admin, ana, anaId } = await setup();
  // A service name no earlier find cached (the registry client caches each normalised query): a catalog server named
  // for this run, whose first word is the directory's Holded, so all three sources are asked.
  const query = `holded ${randomUUID().slice(0, 8)}`;
  const serviceName = `Holded ${query.slice("holded ".length)}`;
  const seeded = await admin.post("/api/v1/mcp-servers", {
    data: {
      name: serviceName,
      transport: "streamable-http",
      url: `http://${FAKE_MCP_HOST}/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    },
  });
  expect(seeded.ok(), `register ${serviceName}: ${seeded.status()} ${await seeded.text()}`).toBe(true);
  const cell = await startCell({ toolCallsFor: findCalls });
  let context: BrowserContext | null = null;
  try {
    const nova = await freshAgent(ANA, ana, anaId, "Nova");
    // The fake registry answers 503 from now on (POST /registry/__control { mode: "fail" }).
    expect((await registryControl({ reset: true, mode: "fail" })).mode).toBe("fail");
    const opened = await openAs(browser, ANA, info.project.name);
    context = opened.context;
    const page = opened.page;
    await openPersonalAgentChat(page, nova.id, nova.dmId);

    const from = cell.connectorFindRequests.length;
    await send(page, `Connect me to ${query}`);
    const result = resultOf(await nextFind(cell, from, nova.id));
    expect(result.registryState).toBe("failed");
    expect(result.registry).toEqual([]);
    expect(result.catalog).toEqual([
      { name: serviceName, host: "fake-mcp", auth: "key", state: "not_connected", checked: true },
    ]);
    expect(result.directory.map((d) => d.name)).toEqual(["Holded", "Holded API"]);
    // The catalog matched, so Ana connects her own account there (the unchanged Connect card), not an offer.
    expect(result.card).toBe("connect");
    // The registry was really asked (and failed), not skipped.
    expect((await registryHits()).queries).toContain(query);
    await expect(
      page.locator('[data-testid="agent-card"]').filter({ hasText: serviceName }).last(),
    ).toBeVisible(WAIT);
    await expect(page.locator(OFFER)).toHaveCount(0);

    // The person's own search reports the same state.
    const own = await ana.post("/api/v1/connectors/find", { data: { query } });
    expect(own.ok(), `POST /connectors/find: ${own.status()}`).toBe(true);
    const mine = ((await own.json()) as { result: ModelResult }).result;
    expect(mine.registryState).toBe("failed");
    expect(mine.registry).toEqual([]);
    expect(mine.catalog.map((c) => c.name)).toEqual([serviceName]);
    expect(mine.directory.map((d) => d.name)).toEqual(["Holded", "Holded API"]);
  } finally {
    await registryControl({ reset: true });
    await cell.stop();
    await closeAll(context);
    await clearMcpServers(admin);
    await ana.dispose();
    await admin.dispose();
  }
});
