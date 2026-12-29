import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { type Actor, apiAs, ensureMember, openAs } from "../support/actors";
import { messagesOf, reviewScreen, startCell } from "../support/agent-section";
import { ensureUnit, ensureUnitRole, listApprovalPolicies, setApprovalPolicy } from "../support/approvals";
import { ANA } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import { FAKE_MCP_TOKEN, FAKE_URL, openTeamBotSheet } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { type CatalogServer, SAM_ADMIN, samAdminApi, seedHoldedCatalog } from "../support/connector-find";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { endInterview } from "../support/interview-seed";
import { freshInterviewAgent } from "../support/onboarding";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * Phase 07.26 end to end (07.26-39; D-29 … D-33, D-45, D-46; AGS4-06, AGS4-07; UI-SPEC § 8). A team bot's fixed
 * connector account against the real API: Finanzas, a team bot of "Finanzas team", uses Holded, a `per_member_secret`
 * server on the fake MCP (`/mcp`, `Authorization: Bearer <key>`). The fake MCP accepts only `Bearer <FAKE_MCP_TOKEN>`
 * (infra/fake-model/fake-mcp.mjs: any other value answers 401) and it keeps no request log, so whose key a call used is
 * proven by its outcome: the bot's fixed key is that token and each member's own key is another value, so a call through
 * Finanzas that succeeds for Mia and for Ana can only have used the bot's key, and the same calls fail with their own
 * keys before the fixed account is connected and after Disconnect.
 *
 * People: Sam, an organization admin (`bot.configure` and `mcp.manage`), configures Finanzas; Mia leads Finanzas's team
 * unit (`bot.configure` on Finanzas, no `mcp.manage`); Ana is a member of that unit and owns Nova, her personal agent.
 * The bots answer through the simulated cell (`startCell`), whose persona calls `ocw_connector_call` (`echo`) when
 * asked about Holded, exactly as apps/openclaw-channel sends it, so the API's proxy decides every call.
 */

test.describe.configure({ mode: "serial" });

const MIA: Actor = { name: "Mia Torres", email: "mia-0726@ocw.test", password: "mia-e2e-password-123" };
const BOT = "Finanzas";
const NOVA = "Nova";
const SHEET = '[data-testid="connector-setup-sheet"]';
const SHARED = `Everyone who can talk to ${BOT} will act in Holded with this account.`;
const LEAD_REFUSAL = "Only admins who manage MCP servers can give a team bot a fixed account.";
/** Each member's own Holded key: a valid header value that the fake MCP refuses (it is not `FAKE_MCP_TOKEN`). */
const MIA_KEY = "mia-own-holded-key-0726";
const ANA_KEY = "ana-own-holded-key-0726";
const WAIT = { timeout: 30_000 };

/** The ids the persona reads (one seed per test). */
const ids = { finanzas: "", nova: "", safeName: "" };

/**
 * The persona: Finanzas and Nova call Holded's `echo` with the message text through `ocw_connector_call` whenever the
 * message names Holded; nothing else.
 */
function toolCallsFor(m: MentionPayload): Array<{ tool: string; args: Record<string, unknown> }> {
  if (m.agent.id !== ids.finanzas && m.agent.id !== ids.nova) return [];
  if (!/holded/iu.test(m.message.text)) return [];
  return [
    {
      tool: "ocw_connector_call",
      args: { connector: ids.safeName, tool: "echo", arguments: { text: m.message.text } },
    },
  ];
}

interface Seed {
  sam: APIRequestContext;
  samId: string;
  mia: APIRequestContext;
  ana: APIRequestContext;
  anaId: string;
  holded: CatalogServer;
  finanzasId: string;
  miaDm: string;
  anaDm: string;
  policyId: string;
}

const tool = (safeName: string, name: string) => `${safeName}__${name}`;

/** Removes the organization rules on Holded's `write_note` (a failed run may leave one) and returns nothing. */
async function clearHoldedRules(sam: APIRequestContext, pattern: string): Promise<void> {
  for (const p of (await listApprovalPolicies(sam, "org")).filter((x) => x.toolPattern === pattern)) {
    const del = await sam.delete(`/api/v1/tool-approval-policies/${p.id}?expectedVersion=${p.version}`);
    expect(del.status(), `remove rule ${p.toolPattern}`).toBe(204);
  }
}

/** Finanzas recreated by Sam in the team unit (agent-memory.spec's `unitId` creation), so it has no grants or account. */
async function freshFinanzas(sam: APIRequestContext, unitId: string): Promise<string> {
  const listed = (await (await sam.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; name: string }>;
  };
  for (const a of listed.agents.filter((x) => x.name === BOT)) {
    expect((await sam.delete(`/api/v1/agents/${a.id}`)).ok(), `delete ${BOT} ${a.id}`).toBe(true);
  }
  const res = await sam.post("/api/v1/agents", {
    data: {
      name: BOT,
      description: "Keeps the books in Holded.",
      instructions: "Answer briefly.",
      modelProvider: "mock",
      modelId: "mock-1",
      unitId,
    },
  });
  expect(res.ok(), `create ${BOT}: ${await res.text()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

/** Grants both Holded tools to a bot (the caller's `PATCH /agents/:id/capabilities`). */
async function grantHolded(api: APIRequestContext, agentId: string, safeName: string, serverId: string) {
  const res = await api.patch(`/api/v1/agents/${agentId}/capabilities`, {
    data: {
      tools: ["echo", "write_note"].map((t) => ({
        sourceKind: "mcp",
        sourceId: serverId,
        tool: tool(safeName, t),
      })),
    },
  });
  expect(res.ok(), `grant Holded to ${agentId}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** The caller's DM with a bot (created, or the existing one). */
async function dmWith(api: APIRequestContext, agentId: string): Promise<string> {
  const res = await api.post("/api/v1/dms", { data: { participants: [{ kind: "agent", id: agentId }] } });
  expect(res.ok(), `DM with ${agentId}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

/** The caller's own Holded key (Settings › Connections' `PUT /connectors/:id/secret`). */
async function saveOwnKey(api: APIRequestContext, serverId: string, value: string): Promise<void> {
  const res = await api.put(`/api/v1/connectors/${serverId}/secret`, { data: { value } });
  expect(res.ok(), `save own key: ${res.status()} ${await res.text()}`).toBe(true);
}

/**
 * Everything one test needs, recreated: Mia (lead) leads "Finanzas team" under "Finanzas", Ana is its member; Holded is
 * in the catalog (`seedHoldedCatalog`: `per_member_secret`, `Authorization: Bearer `), personal agents may use it, and
 * its tools are probed the way the API probes a member-key server (the first member key saved: Sam's own, the fake MCP
 * token, removed right after, so Sam keeps no Holded account); `write_note` carries an "Always ask" organization rule;
 * Finanzas is recreated in the team with both tools; Mia and Ana save their own keys (values the fake refuses) and open
 * their DMs with Finanzas.
 */
async function seed(): Promise<Seed> {
  const admin = await apiAs(ADMIN);
  const miaId = await ensureMember(admin, MIA, "lead");
  // The 07.26 specs share Mia (mia-0726@ocw.test) on one database and the others invite her as a standard member, so
  // her organization role is set here: only a Lead or Admin may lead a unit (`lead_requires_role`).
  await setOrgRole(admin, miaId, "lead");
  const anaId = await ensureMember(admin, ANA, "standard");
  await admin.dispose();
  const { samAdmin: sam, samAdminId: samId } = await samAdminApi();
  const department = await ensureUnit(sam, "department", "Finanzas", null);
  const team = await ensureUnit(sam, "team", "Finanzas team", department);
  await ensureUnitRole(sam, team, miaId, "lead");
  await ensureUnitRole(sam, team, anaId, "member");

  const holded = await seedHoldedCatalog(sam);
  ids.safeName = holded.safeName;
  const opened = await sam.patch(`/api/v1/mcp-servers/${holded.id}`, { data: { personalAllowed: true } });
  expect(opened.ok(), `personal agents may use Holded: ${await opened.text()}`).toBe(true);
  // The API probes a member-key server with the first key a member saves (connectors/probe.ts): a working one here.
  await saveOwnKey(sam, holded.id, FAKE_MCP_TOKEN);
  const removed = await sam.delete(`/api/v1/connectors/${holded.id}/connection`);
  expect(removed.status(), "Sam removes his own Holded key").toBe(204);
  const listed = (await (await sam.get("/api/v1/mcp-servers")).json()) as {
    servers: Array<{
      id: string;
      status: string;
      tools: Array<{ openclawName: string; destructive: boolean }>;
    }>;
  };
  const probed = listed.servers.find((s) => s.id === holded.id);
  expect(probed?.status, "Holded probed").toBe("ready");
  expect(probed?.tools.map((t) => t.openclawName).sort()).toEqual([
    tool(holded.safeName, "echo"),
    tool(holded.safeName, "write_note"),
  ]);

  const pattern = tool(holded.safeName, "write_note");
  await clearHoldedRules(sam, pattern);
  const policy = await setApprovalPolicy(sam, {
    scopeUnitId: null,
    toolPattern: pattern,
    mode: "always",
    approverKind: "requester",
  });

  const finanzasId = await freshFinanzas(sam, team);
  ids.finanzas = finanzasId;
  await grantHolded(sam, finanzasId, holded.safeName, holded.id);

  const mia = await apiAs(MIA);
  const ana = await apiAs(ANA);
  await saveOwnKey(mia, holded.id, MIA_KEY);
  await saveOwnKey(ana, holded.id, ANA_KEY);
  return {
    sam,
    samId,
    mia,
    ana,
    anaId,
    holded,
    finanzasId,
    miaDm: await dmWith(mia, finanzasId),
    anaDm: await dmWith(ana, finanzasId),
    policyId: policy.id,
  };
}

/** Removes what a test left: Holded (every member's and bot's account with it) and its rule; closes the contexts. */
async function cleanup(s: Seed | null): Promise<void> {
  if (!s) return;
  await s.sam.delete(`/api/v1/mcp-servers/${s.holded.id}?clearConnections=true`).catch(() => undefined);
  await clearHoldedRules(s.sam, tool(s.holded.safeName, "write_note")).catch(() => undefined);
  for (const api of [s.sam, s.mia, s.ana]) await api.dispose();
}

/**
 * Posts `text` in a DM as the caller and waits for the bot's reply to it: the reply's body, and the connector call the
 * persona sent for that turn with the API's answer (`connectorRequests`, `/connectors/call`).
 */
async function ask(
  api: APIRequestContext,
  cell: FakeCellPlugin,
  chatId: string,
  text: string,
): Promise<{ body: string; call: { status: number; body: unknown } }> {
  const posted = await postAs(api, chatId, text);
  let reply: FakeCellPlugin["replies"][number] | undefined;
  await expect
    .poll(
      () => {
        reply = cell.replies.find((r) => r.mention.message.id === posted.id);
        return reply !== undefined;
      },
      { ...WAIT, message: `the reply to "${text}"` },
    )
    .toBe(true);
  const eventId = reply?.mention.eventId ?? "";
  const call = cell.connectorRequests.find((r) => r.eventId === eventId && r.route === "/connectors/call");
  expect(call, `the persona's Holded call for "${text}"`).toBeDefined();
  let body = "";
  await expect
    .poll(
      async () => {
        body = (await messagesOf(api, chatId)).find((m) => m.id === reply?.messageId)?.body ?? "";
        return body;
      },
      { ...WAIT, message: `the reply to "${text}" in the chat` },
    )
    .not.toBe("");
  return { body, call: call as { status: number; body: unknown } };
}

/** A call through the proxy that the fake MCP answered with the echo: the bot's fixed key was used. */
function expectEchoed(r: { body: string; call: { status: number; body: unknown } }, text: string) {
  expect(r.call.status, JSON.stringify(r.call.body)).toBe(200);
  expect(r.body).toContain(`Tool ocw_connector_call: echo: ${text}`);
}

/**
 * A call refused because the asker's own key did not work: the fake MCP answered 401 (any key but its token), the proxy
 * marks the member's connection and refuses `needs_reconnect`.
 */
function expectOwnKeyRefused(r: { body: string; call: { status: number; body: unknown } }) {
  expect(r.call.status, JSON.stringify(r.call.body)).toBe(409);
  expect((r.call.body as { error?: { code?: string } }).error?.code).toBe("needs_reconnect");
  expect(r.body).toContain("Tool ocw_connector_call: refused (needs_reconnect)");
}

/** The G3 sheet for Holded, from the bot's Tools settings (Details on the Holded source). */
async function openHoldedSheet(page: Page): Promise<Locator> {
  const settings = await openTeamBotSheet(page, BOT);
  // The source by its name attribute: since 676090a01 its visible name shares a span with the sr-only "MCP server", so
  // no element's text is exactly "Holded". Bounded, so a missing source fails here instead of at the test timeout.
  const source = settings.locator('[data-testid="tool-source"][data-source="Holded"]');
  await source.getByTestId("tool-source-details").click(WAIT);
  const sheet = page.locator(SHEET);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("setup-account")).toBeVisible(WAIT);
  return sheet;
}

const radio = (sheet: Locator, id: string) => sheet.getByTestId(id).getByRole("radio");

/** The bot's setup as Sam reads it (`GET /agents/:id/connectors/:serverId/setup`). */
async function setupOf(s: Seed): Promise<{
  account: { mode: string; fixedAllowed: boolean };
  connection: { status: string } | null;
}> {
  const res = await s.sam.get(`/api/v1/agents/${s.finanzasId}/connectors/${s.holded.id}/setup`);
  expect(res.ok(), `setup: ${res.status()}`).toBe(true);
  return res.json();
}

/**
 * Finanzas's stored fixed account: a superuser read of its `app.connector_accounts` row with custody `bot` (07.40:
 * migration 20261222190000 dropped `app.connector_bot_connections` and moved a bot's fixed account there).
 */
async function botRows(agentId: string) {
  return (
    await asSuperuser<{ status: string; secret_id: string | null }>(
      "select status, secret_id from app.connector_accounts where custody = 'bot' and agent_id = $1",
      [agentId],
    )
  ).rows;
}

/** The member's organization role (`PATCH /members/:userId/role`, idempotent). */
async function setOrgRole(
  admin: APIRequestContext,
  userId: string,
  role: "lead" | "standard",
): Promise<void> {
  const res = await admin.patch(`/api/v1/members/${userId}/role`, { data: { role } });
  expect(res.ok(), `org role ${role}: ${res.status()} ${await res.text()}`).toBe(true);
}

/** Sam's fixed key for Finanzas through the API (the sheet's two acts: the fixed choice, then the key). */
async function connectFixed(s: Seed): Promise<void> {
  const base = `/api/v1/agents/${s.finanzasId}/connectors/${s.holded.id}`;
  const chosen = await s.sam.put(`${base}/account`, { data: { mode: "fixed" } });
  expect(chosen.ok(), `fixed: ${chosen.status()} ${await chosen.text()}`).toBe(true);
  const keyed = await s.sam.put(`${base}/secret`, { data: { value: FAKE_MCP_TOKEN } });
  expect(keyed.ok(), `fixed key: ${keyed.status()} ${await keyed.text()}`).toBe(true);
}

test.beforeAll(() => {
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake MCP server) is set by scripts/e2e-isolated.sh").not.toBe("");
});

// Mia goes back to the standard member the other 07.26 specs expect (her team lead role becomes member with it).
test.afterAll(async () => {
  const admin = await apiAs(ADMIN);
  try {
    const listed = (await (await admin.get("/api/v1/members")).json()) as {
      members: Array<{ userId: string; email: string | null }>;
    };
    const mia = listed.members.find((m) => m.email === MIA.email);
    if (mia) await setOrgRole(admin, mia.userId, "standard");
  } finally {
    await admin.dispose();
  }
});

test("Sam's G3 sheet: Holded's tools and rules, a fixed key used whoever asks; Nova keeps Ana's own account", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  let s: Seed | null = null;
  let cell: FakeCellPlugin | null = null;
  try {
    s = await seed();
    const seeded = s;
    // Nova: Ana's personal agent with both Holded tools; its interview ended by the e2e seed right after it starts
    // (35 D-16: the owner cannot skip it).
    const nova = await freshInterviewAgent(ANA, seeded.anaId);
    ids.nova = nova.id;
    expect(await endInterview(nova.id), "end Nova's interview").toBe("skipped");
    const named = await seeded.ana.patch(`/api/v1/agents/${nova.id}`, { data: { name: NOVA } });
    expect(named.ok(), `name ${NOVA}: ${await named.text()}`).toBe(true);
    await grantHolded(seeded.ana, nova.id, seeded.holded.safeName, seeded.holded.id);

    cell = await startCell({ toolCallsFor });
    await waitBotReady(seeded.sam, seeded.finanzasId);
    await waitBotReady(seeded.ana, nova.id);

    // ---- (a) before: Finanzas uses each asker's own account, and Mia's key is refused by Holded (401)
    expectOwnKeyRefused(await ask(seeded.mia, cell, seeded.miaDm, "Holded echo from Mia, before"));

    const sam = await openAs(browser, SAM_ADMIN, info.project.name);
    try {
      const page = sam.page;
      // ---- (b) the sheet: about the server, the tools with their flags and chips, the rules, each person's account
      const sheet = await openHoldedSheet(page);
      await expect(sheet.getByTestId("setup-status")).toHaveText("Ready");
      await expect(sheet.getByText(`For ${BOT} · MCP server`)).toBeVisible();
      const about = sheet.getByTestId("setup-about");
      await expect(about).toContainText("About this server");
      await expect(sheet.getByText("fake-mcp", { exact: false }).first()).toBeVisible();
      await about.locator("summary").press("Enter");
      await expect(about).toContainText("Streamable HTTP");
      await expect(about).toContainText("Member key");
      const tools = sheet.getByTestId("setup-tools");
      const echo = tools.locator(
        `[data-testid="tool-row"][data-tool="${tool(seeded.holded.safeName, "echo")}"]`,
      );
      const note = tools.locator(
        `[data-testid="tool-row"][data-tool="${tool(seeded.holded.safeName, "write_note")}"]`,
      );
      await expect(echo).toBeHidden();
      await tools.getByTestId("tool-source-toggle").press("Enter");
      await expect(echo).toBeVisible();
      await expect(note).toBeVisible();
      await expect(note.getByTestId("tool-destructive")).toHaveText("Deletes data");
      await expect(note.getByTestId("tool-needs-approval")).toHaveText("Needs approval");
      await expect(echo.getByTestId("tool-destructive")).toHaveCount(0);
      await expect(echo.getByTestId("tool-needs-approval")).toHaveCount(0);
      await expect(sheet.getByTestId("setup-rules")).toContainText("Always ask: write_note.");
      await expect(sheet.getByTestId("setup-rules")).toContainText("Approved by the person who asked.");
      await expect(radio(sheet, "setup-account-member")).toBeChecked();
      await expect(radio(sheet, "setup-account-fixed")).not.toBeChecked();
      await expect(sheet.getByTestId("setup-account-fixed")).toContainText("One shared account");
      await expect(sheet.getByTestId("setup-shared-sentence")).toHaveCount(0);
      await reviewScreen(page, "0726-bot-connector-sheet", { root: SHEET });

      // ---- (c) connect: the fixed choice, the key (the fake MCP's token), then Test lists both tools with it
      await sheet.getByTestId("setup-account-fixed").click();
      await expect(radio(sheet, "setup-account-fixed")).toBeChecked(WAIT);
      await sheet.getByTestId("setup-connect-key").click();
      const dialog = page.getByTestId("setup-key-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(`Key for ${BOT}`);
      await dialog.getByTestId("setup-key-value").fill(FAKE_MCP_TOKEN);
      await dialog.getByTestId("setup-key-save").click();
      await expect(dialog).toBeHidden(WAIT);
      await expect(sheet.getByTestId("setup-connected")).toContainText("Connected as ", WAIT);
      await expect(sheet.getByTestId("setup-shared-sentence")).toHaveText(SHARED);
      await sheet.getByTestId("setup-test-run").click();
      const result = sheet.getByTestId("setup-test-result");
      await expect(result).toHaveAttribute("data-ok", "true", WAIT);
      await expect(result).toHaveText(/^Works · 2 tools with /);
      // The stored key never comes back into the page.
      await expect(sheet).not.toContainText(FAKE_MCP_TOKEN);
      await sheet.getByTestId("setup-test").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-bot-connector-fixed", { root: SHEET });
    } finally {
      await sam.context.close();
    }
    const setup = await setupOf(seeded);
    expect(setup.account.mode).toBe("fixed");
    expect(setup.connection?.status).toBe("connected");

    // ---- (d) whoever asks: Mia, then Ana, act in Holded with Finanzas's key (their own keys are refused by Holded)
    expectEchoed(
      await ask(seeded.mia, cell, seeded.miaDm, "Holded echo from Mia, fixed"),
      "Holded echo from Mia, fixed",
    );
    expectEchoed(
      await ask(seeded.ana, cell, seeded.anaDm, "Holded echo from Ana, fixed"),
      "Holded echo from Ana, fixed",
    );

    // ---- (e) a personal agent is unaffected: Nova still uses Ana's own account, which Holded refuses
    expectOwnKeyRefused(await ask(seeded.ana, cell, nova.dmId, "Holded echo from Ana through Nova"));
  } finally {
    await cell?.stop();
    await cleanup(s);
  }
});

test("Mia, who leads Finanzas's team without mcp.manage: the fixed option is disabled and the API refuses her", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let s: Seed | null = null;
  try {
    s = await seed();
    const seeded = s;
    const base = `/api/v1/agents/${seeded.finanzasId}/connectors/${seeded.holded.id}`;

    const mia = await openAs(browser, MIA, info.project.name);
    try {
      const page = mia.page;
      const sheet = await openHoldedSheet(page);
      await expect(radio(sheet, "setup-account-member")).toBeChecked();
      const fixed = sheet.getByTestId("setup-account-fixed");
      await expect(radio(sheet, "setup-account-fixed")).toHaveAttribute("aria-disabled", "true");
      await expect(fixed).toContainText(LEAD_REFUSAL);
      await sheet.getByTestId("setup-account").scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-bot-connector-disabled", { root: SHEET });
      // Choosing it anyway from the keyboard (an `aria-disabled` card stays focusable so its reason is read) sends nothing.
      const writes: string[] = [];
      page.on("request", (r) => {
        if (r.method() !== "GET" && r.url().includes(`/connectors/${seeded.holded.id}/`))
          writes.push(r.url());
      });
      await fixed.scrollIntoViewIfNeeded();
      await radio(sheet, "setup-account-fixed").focus();
      await page.keyboard.press("Space");
      await expect(radio(sheet, "setup-account-member")).toBeChecked();
      await expect(sheet.getByTestId("setup-connect")).toHaveCount(0);
      expect(writes, "no account write from Mia's sheet").toEqual([]);
    } finally {
      await mia.context.close();
    }

    // The API refuses her account change and her key, and nothing is stored.
    const refusedMode = await seeded.mia.put(`${base}/account`, { data: { mode: "fixed" } });
    expect(refusedMode.status()).toBe(403);
    expect(((await refusedMode.json()) as { error: { code: string } }).error.code).toBe(
      "bot_account_not_allowed",
    );
    const refusedKey = await seeded.mia.put(`${base}/secret`, { data: { value: MIA_KEY } });
    expect(refusedKey.status()).toBe(403);
    expect(((await refusedKey.json()) as { error: { code: string } }).error.code).toBe(
      "bot_account_not_allowed",
    );
    expect(await botRows(seeded.finanzasId)).toEqual([]);
    expect((await setupOf(seeded)).account.mode).toBe("member");

    // Once Sam connected the fixed key, her key still cannot replace it: the stored credential is unchanged.
    await connectFixed(seeded);
    const [before] = await botRows(seeded.finanzasId);
    expect(before?.status).toBe("connected");
    const replaced = await seeded.mia.put(`${base}/secret`, { data: { value: MIA_KEY } });
    expect(replaced.status()).toBe(403);
    expect(((await replaced.json()) as { error: { code: string } }).error.code).toBe(
      "bot_account_not_allowed",
    );
    const unplugged = await seeded.mia.delete(`${base}/connection`);
    expect(unplugged.status(), "Mia cannot disconnect it either").toBe(403);
    expect(await botRows(seeded.finanzasId)).toEqual([before]);
  } finally {
    await cleanup(s);
  }
});

test("Sam's Disconnect returns Finanzas to each person's account; deleting Holded clears its fixed account and secret", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  let s: Seed | null = null;
  let cell: FakeCellPlugin | null = null;
  try {
    s = await seed();
    const seeded = s;
    cell = await startCell({ toolCallsFor });
    await waitBotReady(seeded.sam, seeded.finanzasId);
    await connectFixed(seeded);
    expectEchoed(
      await ask(seeded.mia, cell, seeded.miaDm, "Holded echo from Mia, connected"),
      "Holded echo from Mia, connected",
    );

    // ---- (g) Disconnect: asked first, then the sheet is back on each person's account
    const sam = await openAs(browser, SAM_ADMIN, info.project.name);
    try {
      const page = sam.page;
      const sheet = await openHoldedSheet(page);
      await expect(radio(sheet, "setup-account-fixed")).toBeChecked();
      await expect(sheet.getByTestId("setup-connected")).toBeVisible();
      await sheet.getByTestId("setup-disconnect").click();
      const confirm = page.getByTestId("setup-switch-dialog");
      await expect(confirm).toBeVisible();
      await expect(confirm.getByRole("heading", { name: "Stop using the fixed account?" })).toBeVisible();
      await confirm.getByTestId("setup-switch-confirm").click();
      await expect(confirm).toBeHidden(WAIT);
      await expect(radio(sheet, "setup-account-member")).toBeChecked(WAIT);
      await expect(sheet.getByTestId("setup-connected")).toHaveCount(0);
      await expect(sheet.getByTestId("setup-shared-sentence")).toHaveCount(0);
    } finally {
      await sam.context.close();
    }
    expect(await botRows(seeded.finanzasId)).toEqual([]);
    expect((await setupOf(seeded)).account.mode).toBe("member");
    // Mia's next call goes out with her own key again, and Holded refuses it.
    expectOwnKeyRefused(await ask(seeded.mia, cell, seeded.miaDm, "Holded echo from Mia, after Disconnect"));

    // ---- (h) the server deleted: the bot's fixed account and its sealed secret go with it
    await connectFixed(seeded);
    const [row] = await botRows(seeded.finanzasId);
    expect(row?.status).toBe("connected");
    const secretId = row?.secret_id ?? "";
    expect(secretId, "the fixed key's secret").not.toBe("");
    const deleted = await seeded.sam.delete(`/api/v1/mcp-servers/${seeded.holded.id}?clearConnections=true`);
    expect(deleted.ok(), `delete Holded: ${deleted.status()}`).toBe(true);
    const rows = await asSuperuser<{ n: number }>(
      "select count(*)::int as n from app.connector_accounts where custody = 'bot' and agent_id = $1",
      [seeded.finanzasId],
    );
    expect(rows.rows[0]?.n, "no bot account row for Finanzas").toBe(0);
    const secrets = await asSuperuser<{ n: number }>(
      "select count(*)::int as n from app.secrets where id = $1",
      [secretId],
    );
    expect(secrets.rows[0]?.n, "no stored secret for Finanzas's fixed key").toBe(0);
  } finally {
    await cell?.stop();
    await cleanup(s);
  }
});
