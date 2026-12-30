import { type APIRequestContext, expect, type Locator, type Page } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import {
  ask,
  bothThemes,
  cellToken,
  clearMcpServers,
  clearPlugins,
  ensurePluginInstalled,
  FAKE_MCP_HOST,
  FAKE_MCP_TOKEN,
  FAKE_URL,
  freshPersonalBot,
  freshTeamBot,
  NOTES,
  openAgentSettings,
  openPersonalAgentChat,
  openTeamBotSheet,
  PLUGIN_TOOLS,
} from "../support/bot-tools";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { test } from "../support/keys-test";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

/**
 * Settings › MCP servers (03.1-13; SC6, BOT-08, BOT-10). An admin registers the fake MCP server with a
 * write-only bearer; the simulated cell probes it (through `hostMap`, so `fake-mcp:4291` reaches loopback) and
 * the API records `echo` (read-only) and `write_note` (changes data). The credential never comes back to the
 * browser. A bot manager then enables one tool per bot, and the bot uses it through the real gate; personal bots
 * see the server only once the admin allows it for personal bots.
 */

test.describe.configure({ mode: "serial" });

const MCP_URL = `http://${FAKE_MCP_HOST}/mcp`;

function newCell(token: string) {
  return new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    autoDone: true,
    hostMap: { [FAKE_MCP_HOST]: FAKE_URL ? new URL(FAKE_URL).host : "" },
    pluginTools: PLUGIN_TOOLS,
    stepMs: 1000,
  });
}

const serverCard = (page: Page, name: string) =>
  page.locator(`[data-testid="mcp-server"][data-name="${name}"]`);

async function openServerDetails(card: Locator) {
  const toggle = card.getByTestId("mcp-details");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

async function addServer(page: Page, name: string, bearer: string) {
  await page.getByTestId("mcp-add").first().click();
  const dialog = page.getByTestId("mcp-server-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("mcp-name").fill(name);
  await dialog.getByTestId("mcp-url").fill(MCP_URL);
  await dialog.getByTestId("mcp-add-header").click();
  await expect(dialog.getByTestId("mcp-header-name")).toHaveValue("Authorization");
  await dialog.getByTestId("mcp-header-value").fill(`Bearer ${bearer}`);
  return dialog;
}

async function flip(card: Locator, flag: string, checked: boolean) {
  const sw = card.getByTestId(`mcp-flag-${flag}`);
  await sw.click();
  if (checked) await expect(sw).toBeChecked();
  else await expect(sw).not.toBeChecked();
}

test("admin: register an MCP server with a write-only credential, see its tools, govern it, re-probe, and see a failing one", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  test.skip(!FAKE_URL, "OCW_E2E_FAKE_URL is not set (the fake MCP server is not running)");

  const admin = await apiAs(ADMIN);
  await clearMcpServers(admin);
  const sandbox = (
    (await (await admin.get("/api/v1/mcp-servers")).json()) as { sandbox: { available: boolean } }
  ).sandbox;
  const cell = newCell(token);
  await cell.start();
  try {
    const boss = await openAs(browser, ADMIN, project);
    const page = boss.page;
    await page.goto(`${BASE_URL}/settings/mcp-servers`);
    if (!mobile) await expect(page.getByTestId("settings-nav-mcp-servers")).toBeVisible();
    await expect(page.getByTestId("mcp-empty")).toBeVisible();

    // ---- add "Docs" (streamable HTTP + bearer)
    const dialog = await addServer(page, "Docs", FAKE_MCP_TOKEN);
    await expect(dialog.getByTestId("mcp-transport-streamable-http").locator("input")).toBeChecked();
    if (!sandbox.available) {
      await expect(dialog.getByTestId("mcp-transport-sandboxed-stdio")).toContainText(
        "Sandbox not configured",
      );
      await expect(dialog.getByTestId("mcp-transport-sandboxed-stdio").locator("input")).toBeDisabled();
    }
    await expect(dialog).toContainText("HTTPS, or http to an internal service name");
    await bothThemes(page, `mcp-server-dialog-${tag}`);
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();

    // ---- the cell probes it: Probing, then Ready with both tools and their effect
    const docs = serverCard(page, "Docs");
    await expect(docs.getByTestId("mcp-status")).toHaveText("Probing");
    await expect(docs.getByTestId("mcp-status")).toHaveText("Ready", { timeout: 15_000 });
    await expect(docs.getByTestId("mcp-details")).toContainText("can change data");
    await openServerDetails(docs);
    await expect(docs.getByTestId("mcp-tools")).toBeVisible();
    await expect(
      docs.locator('[data-testid="mcp-tool"][data-tool="echo"] [data-testid="tool-effect"]'),
    ).toHaveText("Read-only");
    await expect(
      docs.locator('[data-testid="mcp-tool"][data-tool="write_note"] [data-testid="tool-effect"]'),
    ).toHaveText("Changes data");

    // ---- write-only credential: only "Authorization • set", never the value
    await expect(docs.getByTestId("mcp-header")).toBeVisible();
    await expect(docs.getByTestId("mcp-header")).toContainText("Authorization");
    await expect(docs.getByTestId("mcp-header")).toContainText("• set");
    expect(await page.content()).not.toContain(FAKE_MCP_TOKEN);
    await docs.getByTestId("mcp-edit").click();
    const edit = page.getByTestId("mcp-server-dialog");
    await expect(edit).toContainText("Streamable HTTP");
    await expect(edit.locator('input[name="mcp-transport"]')).toHaveCount(0);
    await expect(edit.getByTestId("mcp-header-name")).toHaveValue("Authorization");
    await expect(edit.getByTestId("mcp-header-value")).toHaveCount(0);
    await expect(edit).toContainText("Value set, hidden");
    expect(await page.content()).not.toContain(FAKE_MCP_TOKEN);
    await page.keyboard.press("Escape");
    await expect(edit).toBeHidden();

    // ---- flags persist (personal bots stays off for the next test)
    // ADR-0182: a new server works in personal agents unless the admin turned that off in the dialog.
    await expect(docs.getByTestId("mcp-flag-personalAllowed")).toBeChecked();
    await flip(docs, "trustedChaining", true);
    await page.reload();
    await expect(serverCard(page, "Docs").getByTestId("mcp-flag-personalAllowed")).toBeChecked();
    await expect(serverCard(page, "Docs").getByTestId("mcp-flag-trustedChaining")).toBeChecked();
    await flip(serverCard(page, "Docs"), "personalAllowed", false);
    await flip(serverCard(page, "Docs"), "trustedChaining", false);
    await page.reload();
    await expect(serverCard(page, "Docs").getByTestId("mcp-flag-personalAllowed")).not.toBeChecked();
    await expect(serverCard(page, "Docs").getByTestId("mcp-flag-trustedChaining")).not.toBeChecked();

    // ---- Check refreshes the tools without overriding the disclosure (the reload closed it).
    await openServerDetails(docs);
    await expect(docs.getByTestId("mcp-reprobe")).toHaveAccessibleName("Check Docs");
    await docs.getByTestId("mcp-reprobe").click();
    await expect(serverCard(page, "Docs").getByTestId("mcp-status")).toHaveText("Probing");
    await expect(serverCard(page, "Docs").getByTestId("mcp-status")).toHaveText("Ready", { timeout: 15_000 });
    await expect(docs.getByTestId("mcp-tools")).toBeVisible();
    await docs.getByTestId("mcp-details").press("Enter");
    await expect(docs.getByTestId("mcp-tools")).toBeHidden();
    await expect(docs.getByTestId("mcp-status")).toBeVisible();

    // ---- a wrong token: Error with the reason (and still no credential on the page)
    const broken = await addServer(page, "Broken", "wrong-token");
    await broken.getByTestId("mcp-save").click();
    await expect(broken).toBeHidden();
    const bad = serverCard(page, "Broken");
    await expect(bad.getByTestId("mcp-status")).toHaveText("Error", { timeout: 15_000 });
    await expect(bad.getByTestId("mcp-status-detail")).toContainText("refused the credentials (HTTP 401)");
    expect(await page.content()).not.toContain("wrong-token");
    await bad.scrollIntoViewIfNeeded();
    if (!mobile) await bothThemes(page, "mcp-servers-error-1440");

    // ---- delete asks first
    await bad.getByTestId("mcp-delete").click();
    const confirm = page.getByTestId("mcp-delete-dialog");
    await expect(confirm).toContainText("Delete Broken?");
    await confirm.getByTestId("mcp-delete-confirm").click();
    await expect(bad).toHaveCount(0);

    await serverCard(page, "Docs").scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-servers-${tag}`);
    await boss.context.close();
  } finally {
    await cell.stop();
    await admin.dispose();
  }
});

test("bot manager: enable one MCP tool on a team bot and use it; personal bots get it once the admin allows the server", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  test.skip(!FAKE_URL, "OCW_E2E_FAKE_URL is not set (the fake MCP server is not running)");

  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const cell = newCell(token);
  await cell.start();
  const samApi = await apiAs(SAM);
  try {
    // Docs from the previous test (registered through the API when this test runs alone).
    let list = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
      servers: Array<{ id: string; name: string; safeName: string; status: string }>;
    };
    if (!list.servers.some((s) => s.name === "Docs")) {
      const res = await admin.post("/api/v1/mcp-servers", {
        data: {
          name: "Docs",
          transport: "streamable-http",
          url: MCP_URL,
          headers: [{ name: "Authorization", value: `Bearer ${FAKE_MCP_TOKEN}` }],
        },
      });
      expect(res.ok(), "register Docs").toBe(true);
    }
    await expect
      .poll(
        async () => {
          list = (await (await admin.get("/api/v1/mcp-servers")).json()) as typeof list;
          return list.servers.find((s) => s.name === "Docs")?.status;
        },
        { timeout: 20_000 },
      )
      .toBe("ready");
    const docs = list.servers.find((s) => s.name === "Docs") as (typeof list.servers)[number];
    expect(
      (await admin.patch(`/api/v1/mcp-servers/${docs.id}`, { data: { personalAllowed: false } })).ok(),
    ).toBe(true);
    const echo = `${docs.safeName}__echo`;
    const writeNote = `${docs.safeName}__write_note`;
    // A plugin too, so the bot's list shows two sources.
    await ensurePluginInstalled(admin, NOTES, "1.0.0");

    const teamName = mobile ? "Archivist" : "Librarian";
    const teamId = await freshTeamBot(admin, teamName);
    const dmId = ((await (await samApi.post(`/api/v1/agents/${teamId}/dm`)).json()) as { dmId: string }).dmId;

    // ---- the admin enables echo (only) on the team bot
    const boss = await openAs(browser, ADMIN, project);
    const sheet = await openTeamBotSheet(boss.page, teamName);
    const tools = sheet.getByTestId("tools-section");
    await expect(tools.locator('[data-testid="tool-source"][data-source="Docs"]')).toContainText(
      "MCP server",
    );
    await expect(tools.locator(`[data-testid="tool-source"][data-source="${NOTES}"]`)).toContainText(
      "Plugin",
    );
    const docsToggle = tools.locator('[data-source="Docs"]').getByTestId("tool-source-toggle");
    await expect(docsToggle).toHaveAttribute("aria-expanded", "false");
    await docsToggle.press("Enter");
    await expect(docsToggle).toHaveAttribute("aria-expanded", "true");
    const echoRow = tools.locator(`[data-testid="tool-row"][data-tool="${echo}"]`);
    const noteRow = tools.locator(`[data-testid="tool-row"][data-tool="${writeNote}"]`);
    await expect(echoRow.getByTestId("tool-effect")).toHaveText("Read-only");
    await expect(noteRow.getByTestId("tool-effect")).toHaveText("Changes data");
    await echoRow.getByTestId("tool-switch").click();
    await expect(echoRow.getByTestId("tool-switch")).toBeChecked();
    await expect(noteRow.getByTestId("tool-switch")).not.toBeChecked();
    await tools.scrollIntoViewIfNeeded();
    await bothThemes(boss.page, `bot-tools-${tag}`);
    await boss.page.keyboard.press("Escape");

    // ---- Sam asks the team bot to call echo: allowed by the real gate; write_note was never in the turn
    // 07.25 (D-06, D-46): every bot turn also offers `ocw_file_send` (a reserved platform slot); 07.26 (D-22, D-25,
    // D-36): every bot turn also offers `ocw_connector_find` and `ocw_skill_read` (a team bot has no profile tool).
    // A live, untainted turn can propose a mission and react. Keep the exact set to catch write_note.
    const sam = await openAs(browser, SAM, project);
    await sam.page.goto(`${BASE_URL}/chat/dm/${dmId}`);
    await expect(sam.page.getByTestId("dm-view")).toBeVisible();
    await ask(
      sam.page,
      'say hi [[call echo {"text":"hi"}]]',
      `Tool ${echo}: allowed`,
      `[turn tools: ${echo},ocw_agent_card,ocw_api_draft,ocw_ask,ocw_automation_propose,ocw_connect,ocw_connections,ocw_connector_find,ocw_file_send,ocw_memory_search,ocw_mission_propose,ocw_react,ocw_recall,ocw_search,ocw_skill_draft,ocw_skill_read,ocw_start_work_zone,ocw_task_continue,ocw_task_finish,ocw_task_start,ocw_work_zone_projects]`,
    );

    // ---- Sam's personal bot: Docs is listed but off for personal bots
    const personal = await freshPersonalBot(SAM, samId);
    // 07.23: the personal bot lives in the Agent section; Bot settings is the chat menu's Agent settings.
    await openPersonalAgentChat(sam.page, personal.id, personal.dmId);
    let mine = (await openAgentSettings(sam.page)).getByTestId("tools-section");
    let myEcho = mine.locator(`[data-testid="tool-row"][data-tool="${echo}"]`);
    await mine.locator('[data-source="Docs"]').getByTestId("tool-source-toggle").click();
    await expect(myEcho.getByTestId("tool-switch")).toBeDisabled();
    await expect(
      mine.locator('[data-testid="tool-source"][data-source="Docs"]').getByTestId("tool-source-reason"),
    ).toHaveText("Turned off for personal bots by your organization");
    // Sam manages his own bot but not the registry: no admin link.
    await expect(mine.getByRole("link", { name: /Manage/ })).toHaveCount(0);
    await myEcho.scrollIntoViewIfNeeded();
    await bothThemes(sam.page, `bot-tools-personal-${tag}`);
    await sam.page.keyboard.press("Escape");

    // ---- the admin allows Docs for personal bots
    await boss.page.goto(`${BASE_URL}/settings/mcp-servers`);
    await flip(serverCard(boss.page, "Docs"), "personalAllowed", true);

    // ---- Sam finds echo on and uses it in his DM
    await sam.page.reload();
    await expect(sam.page.getByTestId("agent-chat-header")).toBeVisible();
    mine = (await openAgentSettings(sam.page)).getByTestId("tools-section");
    myEcho = mine.locator(`[data-testid="tool-row"][data-tool="${echo}"]`);
    // Docs is allowed now; the notes plugin is still off for personal bots.
    await expect(
      mine.locator('[data-testid="tool-source"][data-source="Docs"]').getByTestId("tool-source-reason"),
    ).toHaveCount(0);
    await expect(
      mine.locator(`[data-testid="tool-source"][data-source="${NOTES}"]`).getByTestId("tool-source-reason"),
    ).toBeVisible();
    await mine.locator('[data-source="Docs"]').getByTestId("tool-source-toggle").click();
    // ADR-0182: allowed by the company is on in his own agent, with nothing to set.
    await expect(myEcho.getByTestId("tool-switch")).toBeEnabled();
    await expect(myEcho.getByTestId("tool-switch")).toBeChecked();
    await sam.page.keyboard.press("Escape");
    await ask(sam.page, 'and here [[call echo {"text":"me"}]]', `Tool ${echo}: allowed`);

    await sam.context.close();
    await boss.context.close();
  } finally {
    await clearPlugins(admin, cell).catch(() => undefined);
    await clearMcpServers(admin).catch(() => undefined);
    await cell.stop();
    const listed = (await (await samApi.get("/api/v1/agents")).json()) as {
      agents: Array<{ id: string; scope: string; ownerUserId: string | null }>;
    };
    for (const a of listed.agents.filter((x) => x.scope === "personal" && x.ownerUserId === samId)) {
      await samApi.delete(`/api/v1/agents/${a.id}`);
    }
    await samApi.dispose();
    await admin.dispose();
  }
});

test("member: no MCP servers entry, and the page asks for an admin", async ({ browser }, info) => {
  const project = info.project.name;
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  const dev = await openAs(browser, SAM, project);
  await dev.page.goto(`${BASE_URL}/settings/mcp-servers`);
  await expect(dev.page.getByTestId("mcp-admin-only")).toBeVisible();
  await expect(dev.page.getByTestId("mcp-add")).toHaveCount(0);
  if (project !== "mobile") await expect(dev.page.getByTestId("settings-nav-mcp-servers")).toHaveCount(0);
  await dev.context.close();
});

// ---------------------------------------------------------------- 07.4-06: connector auth modes (D-01, CONN-01)

const CRM = "Acme CRM";
const CLIENT_CANARY = "e2e-client-secret-canary";

/** Removes the named servers, disconnecting any member (per-member connectors answer 409 otherwise). */
async function removeServers(admin: APIRequestContext, names: readonly string[]) {
  const list = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
    servers: Array<{ id: string; name: string }>;
  };
  for (const s of list.servers.filter((x) => names.includes(x.name))) {
    expect((await admin.delete(`/api/v1/mcp-servers/${s.id}?clearConnections=true`)).ok()).toBe(true);
  }
}

test("admin: register a connector where each member signs in, with a pre-registered client; the list shows its mode", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const project = info.project.name;
  const admin = await apiAs(ADMIN);
  await removeServers(admin, [CRM]);
  try {
    const boss = await openAs(browser, ADMIN, project);
    const page = boss.page;
    await page.goto(`${BASE_URL}/settings/mcp-servers`);
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("mcp-name").fill(CRM);
    await dialog.getByTestId("mcp-url").fill("https://mcp.acme.example/mcp");
    await expect(dialog.getByTestId("mcp-auth-mode-org_secret").locator("input")).toBeChecked();
    await dialog.getByTestId("mcp-auth-mode-per_member_oauth").click();
    await expect(dialog.getByTestId("mcp-auth-mode-per_member_oauth").locator("input")).toBeChecked();
    // Member sign-in: no organization headers; the redirect URI to register at the provider.
    await expect(dialog.getByTestId("mcp-add-header")).toHaveCount(0);
    await expect(dialog.getByTestId("mcp-redirect-uri")).toHaveValue(
      /\/api\/v1\/connectors\/oauth\/callback$/,
    );
    await expect(dialog.getByTestId("mcp-auth-explanation")).toContainText("Settings › Connections");
    await dialog.getByTestId("mcp-oauth-client-toggle").click();
    await dialog.getByTestId("mcp-oauth-issuer").fill("https://auth.acme.example");
    await dialog.getByTestId("mcp-oauth-client-id").fill("ocw-production");
    await dialog.getByTestId("mcp-oauth-client-secret").fill(CLIENT_CANARY);
    await dialog.getByTestId("mcp-oauth-scopes").fill("crm.read crm.write");
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();

    const card = serverCard(page, CRM);
    await expect(card.getByTestId("mcp-auth-badge")).toHaveText("Member sign-in");
    await expect(card.getByTestId("mcp-member-count")).toHaveText("No members connected yet");
    expect(await page.content()).not.toContain(CLIENT_CANARY);

    const list = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
      servers: Array<{
        name: string;
        authMode: string;
        oauthScopes: string[] | null;
        oauthClients: unknown[];
      }>;
    };
    const saved = list.servers.find((s) => s.name === CRM);
    expect(saved).toMatchObject({
      authMode: "per_member_oauth",
      oauthScopes: ["crm.read", "crm.write"],
      oauthClients: [{ issuer: "https://auth.acme.example", clientId: "ocw-production", hasSecret: true }],
    });
    expect(JSON.stringify(list)).not.toContain(CLIENT_CANARY);
    await boss.context.close();
  } finally {
    await removeServers(admin, [CRM]).catch(() => undefined);
    await admin.dispose();
  }
});

// ---------------------------------------------------------------- 07.4-06 Task 3: the whole admin experience (C-03)

const LEDGER = "Ledger";
const TICKETS = "Tickets";
const WIKI = "Wiki";
const AUTH_SERVERS = [CRM, LEDGER, TICKETS, WIKI];

type ServerJson = { id: string; name: string; memberConnections: number };
type ListJson = {
  servers: ServerJson[];
  sandbox: { available: boolean; servers: string[] };
  oauth?: { redirectUri: string; clientMetadataUrl: string | null; oauthAvailable: boolean };
};

/** axe on `selector` in light and in dark (the theme switched the way `bothThemes` does). */
async function a11yBothThemes(page: Page, selector: string) {
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, selector);
  await page.emulateMedia({ colorScheme: "light" });
}

/** At 390 every control is at least 44×44: a control inside a <label> is measured by its label (the hit area). */
async function expectTouchTargets(scope: Locator, what: string) {
  const small = await scope.evaluateAll((roots) => {
    const out: string[] = [];
    for (const root of roots) {
      for (const el of root.querySelectorAll<HTMLElement>(
        'button, input:not([type="hidden"]), [role="switch"], [role="combobox"], a[href]',
      )) {
        if (el.closest('[data-slot="dialog-content"] > button[aria-label="Close"]') === el) continue;
        const target = (el.closest("label") as HTMLElement | null) ?? el;
        const r = target.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue; // hidden (sr-only radios are measured through their label)
        if (r.width < 44 || r.height < 44) {
          out.push(
            `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}" ${Math.round(r.width)}x${Math.round(r.height)}`,
          );
        }
      }
    }
    return out;
  });
  expect(small, `controls under 44×44 in ${what}`).toEqual([]);
}

/** Seeds `n` member connections on a server (the member connection routes are 07.4-10's; ids only, no secret). */
async function seedConnections(serverId: string, n: number) {
  const org = (
    await asSuperuser<{ organization_id: string }>(
      "select organization_id from app.mcp_servers where id = $1",
      [serverId],
    )
  ).rows[0]?.organization_id;
  for (let i = 0; i < n; i++) {
    await asSuperuser(
      `insert into app.connector_accounts
         (organization_id, server_id, custody, method, audience_kind, owner_user_id, label, label_key, aad_form, status)
       values ($1, $2, 'member', 'oauth', 'owner', gen_random_uuid(), 'Personal', 'personal', 2, 'connected')`,
      [org, serverId],
    );
  }
}

async function serverNamed(admin: APIRequestContext, name: string): Promise<ServerJson> {
  const list = (await (await admin.get("/api/v1/mcp-servers")).json()) as ListJson;
  const s = list.servers.find((x) => x.name === name);
  expect(s, name).toBeTruthy();
  return s as ServerJson;
}

test("admin: every connector mode, the HTTPS notice, list badges and the disconnect confirmations, at both widths and themes", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";
  const admin = await apiAs(ADMIN);
  await removeServers(admin, AUTH_SERVERS);
  try {
    // ---- seed the list: an organization server, a sign-in connector with 3 members, one that needs a client
    const wiki = await admin.post("/api/v1/mcp-servers", {
      data: {
        name: WIKI,
        transport: "streamable-http",
        url: "https://wiki.acme.example/mcp",
        headers: [{ name: "Authorization", value: "Bearer e2e-wiki-token" }],
      },
    });
    expect(wiki.ok(), "create Wiki").toBe(true);
    // No cell runs in this test: show the organization server as probed.
    await asSuperuser("update app.mcp_servers set status = 'ready', probed_at = now() where name = $1", [
      WIKI,
    ]);
    for (const [name, url] of [
      [CRM, "https://mcp.acme.example/mcp"],
      [TICKETS, "https://tickets.acme.example/mcp"],
    ] as const) {
      const res = await admin.post("/api/v1/mcp-servers", {
        data: {
          name,
          transport: "streamable-http",
          url,
          authMode: "per_member_oauth",
          ...(name === CRM
            ? { oauthClient: { issuer: "https://auth.acme.example", clientId: "ocw-production" } }
            : {}),
        },
      });
      expect(res.ok(), `create ${name}`).toBe(true);
    }
    await seedConnections((await serverNamed(admin, CRM)).id, 3);
    // The connectors module records needs_client when the provider allows no automatic registration (07.4-10).
    await asSuperuser("update app.mcp_servers set oauth_status = 'needs_client' where name = $1", [TICKETS]);

    const boss = await openAs(browser, ADMIN, project);
    const page = boss.page;
    // The stdio sandbox is not configured in the e2e stack: the list says it is, so the transport can be picked.
    let oauthAvailable = true;
    let ledgerZero = false;
    await page.route("**/api/v1/mcp-servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const res = await route.fetch();
      const json = (await res.json()) as ListJson;
      json.sandbox = { available: true, servers: ["everything"] };
      if (json.oauth) json.oauth.oauthAvailable = oauthAvailable;
      if (ledgerZero) for (const s of json.servers) if (s.name === LEDGER) s.memberConnections = 0;
      await route.fulfill({ response: res, json });
    });
    await page.goto(`${BASE_URL}/settings/mcp-servers`);
    await expect(serverCard(page, CRM)).toBeVisible();

    // ---- the dialog in each mode
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByTestId("mcp-name").fill(LEDGER);
    await dialog.getByTestId("mcp-url").fill("https://ledger.acme.example/mcp");
    await expect(dialog.getByTestId("mcp-auth-mode-org_secret").locator("input")).toBeChecked();
    await expect(dialog.getByTestId("mcp-add-header")).toBeVisible();
    await expect(dialog.getByTestId("mcp-oauth-https-hint")).toHaveCount(0);
    await bothThemes(page, `mcp-auth-org-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');

    // stdio: both member options are disabled with the reason; back to a remote transport
    await dialog.getByTestId("mcp-transport-sandboxed-stdio").click();
    for (const mode of ["per_member_oauth", "per_member_secret"]) {
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`).locator("input")).toBeDisabled();
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`)).toContainText("Needs a remote server");
    }
    await dialog.getByTestId("mcp-transport-streamable-http").click();
    await dialog.getByTestId("mcp-url").fill("https://ledger.acme.example/mcp");

    // sign-in: redirect URI, pre-registered client with scopes
    await dialog.getByTestId("mcp-auth-mode-per_member_oauth").click();
    await expect(dialog.getByTestId("mcp-redirect-uri")).toHaveValue(
      /\/api\/v1\/connectors\/oauth\/callback$/,
    );
    await dialog.getByTestId("mcp-oauth-client-toggle").click();
    await expect(dialog.getByTestId("mcp-oauth-client-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(dialog.getByTestId("mcp-oauth-scopes")).toBeVisible();
    await dialog.getByTestId("mcp-oauth-client-id").scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-oauth-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the sign-in dialog");

    // member key: header name (default Authorization) and prefix; no organization headers
    await dialog.getByTestId("mcp-auth-mode-per_member_secret").click();
    await expect(dialog.getByTestId("mcp-member-header")).toHaveValue("Authorization");
    await expect(dialog.getByTestId("mcp-member-prefix")).toHaveAttribute("placeholder", "Bearer ");
    await expect(dialog).toContainText("Members paste only the key. The prefix is added for them.");
    await expect(dialog.getByTestId("mcp-add-header")).toHaveCount(0);
    await dialog.getByTestId("mcp-member-header").fill("X-Api-Key");
    await dialog.getByTestId("mcp-member-header").scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-key-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the member key dialog");
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();

    const ledger = serverCard(page, LEDGER);
    await expect(ledger.getByTestId("mcp-auth-badge")).toHaveText("Member key");
    await openServerDetails(ledger);
    await expect(ledger.getByTestId("mcp-member-header-chip")).toBeVisible();
    await expect(ledger.getByTestId("mcp-member-header-chip")).toHaveText("X-Api-Key· each member's key");
    await expect(ledger.getByTestId("mcp-status")).toHaveText("Waiting for a member to connect");
    await expect(ledger.getByTestId("mcp-tools-empty")).toHaveText(
      "Tools appear after the first member connects.",
    );
    // A per-member connector's Check uses the admin's own connection (07.4-13, R6).
    await expect(ledger.getByTestId("mcp-reprobe")).toBeVisible();
    await expect(ledger.getByTestId("mcp-member-count")).toHaveText("No members connected yet");

    // ---- the list: counts, client, needs-client warning; the organization server is unchanged
    const crm = serverCard(page, CRM);
    await expect(crm.getByTestId("mcp-auth-badge")).toHaveText("Member sign-in");
    await expect(crm.getByTestId("mcp-member-count")).toHaveText("3 members connected");
    await openServerDetails(crm);
    await expect(crm.getByText("Client: pre-registered (auth.acme.example)")).toBeVisible();
    await expect(crm).toContainText("Client: pre-registered (auth.acme.example)");
    await expect(crm.getByTestId("mcp-reprobe")).toBeVisible();
    const tickets = serverCard(page, TICKETS);
    await expect(tickets.getByTestId("mcp-oauth-status")).toHaveText("Needs an OAuth client");
    await expect(tickets.getByTestId("mcp-needs-client-detail")).toContainText(
      "Tickets doesn't allow automatic registration. Register Tandem at the provider with the redirect URI",
    );
    await expect(serverCard(page, WIKI).getByTestId("mcp-auth-badge")).toHaveCount(0);
    await expect(serverCard(page, WIKI).getByTestId("mcp-reprobe")).toBeVisible();
    await crm.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-list-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-list"]');
    if (mobile) await expectTouchTargets(crm, "a connector card");

    // ---- mode switch with members: the count comes from the list, before any request (R4)
    const patches: Array<Record<string, unknown>> = [];
    page.on("request", (r) => {
      if (r.method() === "PATCH" && r.url().includes("/api/v1/mcp-servers/")) {
        patches.push(JSON.parse(r.postData() ?? "{}") as Record<string, unknown>);
      }
    });
    await crm.getByTestId("mcp-edit").click();
    await expect(dialog.getByTestId("mcp-oauth-client-stored")).toContainText("Client ID ocw-production");
    await dialog.getByTestId("mcp-auth-mode-org_secret").click();
    await dialog.getByTestId("mcp-save").click();
    const confirm = page.getByTestId("mcp-clear-connections-confirm");
    await expect(confirm).toContainText("Disconnect 3 members?");
    await expect(confirm).toContainText(
      "Switching Acme CRM to Organization headers deletes every member's saved sign-in or key. Bots stop acting with members' own accounts.",
    );
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    expect(patches).toEqual([]);
    await bothThemes(page, `mcp-auth-switch-confirm-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-clear-connections-confirm"]');
    await confirm.getByTestId("mcp-clear-connections-submit").click();
    await expect(dialog).toBeHidden();
    expect(patches).toEqual([{ authMode: "org_secret", clearConnections: true }]);
    await expect(crm.getByTestId("mcp-auth-badge")).toHaveCount(0);
    expect((await serverNamed(admin, CRM)).memberConnections).toBe(0);
    // An organization server again: the cell is asked to probe it (no cell here). Removed so no spinner runs below.
    await removeServers(admin, [CRM]);

    // ---- fallback: the list says 0 members, the API answers 409 with 3: the same confirmation, with 3
    await seedConnections((await serverNamed(admin, LEDGER)).id, 3);
    ledgerZero = true;
    await page.reload();
    await expect(ledger.getByTestId("mcp-member-count")).toHaveText("No members connected yet");
    patches.length = 0;
    await ledger.getByTestId("mcp-edit").click();
    await dialog.getByTestId("mcp-auth-mode-per_member_oauth").click();
    await dialog.getByTestId("mcp-save").click();
    await expect(confirm).toContainText("Disconnect 3 members?");
    await expect(confirm).toContainText("They'll need to connect again.");
    await expect(page.getByTestId("mcp-clear-connections-confirm")).toHaveCount(1);
    await confirm.getByTestId("mcp-clear-connections-submit").click();
    await expect(dialog).toBeHidden();
    expect(patches).toEqual([
      { authMode: "per_member_oauth" },
      { authMode: "per_member_oauth", clearConnections: true },
    ]);
    ledgerZero = false;
    await expect(ledger.getByTestId("mcp-auth-badge")).toHaveText("Member sign-in");

    // ---- delete with members
    await seedConnections((await serverNamed(admin, TICKETS)).id, 3);
    await page.reload();
    await expect(tickets.getByTestId("mcp-member-count")).toHaveText("3 members connected");
    await tickets.getByTestId("mcp-delete").click();
    const del = page.getByTestId("mcp-delete-dialog");
    await expect(del).toContainText("Delete Tickets?");
    await expect(del).toContainText("3 members are connected; their sign-ins and keys are deleted too.");
    await expect(del.getByTestId("mcp-delete-confirm")).toHaveText("Delete and disconnect 3");
    await bothThemes(page, `mcp-delete-members-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-delete-dialog"]');
    await del.getByTestId("mcp-delete-confirm").click();
    await expect(tickets).toHaveCount(0);

    // ---- no HTTPS: member sign-in is disabled and the notice says how to fix it
    oauthAvailable = false;
    await page.reload();
    await page.getByTestId("mcp-add").first().click();
    const sign = dialog.getByTestId("mcp-auth-mode-per_member_oauth");
    await expect(sign).toContainText("Needs HTTPS");
    await expect(sign.locator("input")).toBeDisabled();
    const hint = dialog.getByTestId("mcp-oauth-https-hint");
    await expect(hint).toBeVisible();
    await expect(hint).toHaveAttribute("role", "note");
    await expect(hint).toContainText("pnpm ocw enable proxy");
    await hint.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-https-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    await page.keyboard.press("Escape");
    await boss.context.close();
  } finally {
    await removeServers(admin, AUTH_SERVERS).catch(() => undefined);
    await admin.dispose();
  }
});

// ---------------------------------------------------------------- 07.4-10 (WINDOWS #179): CIMD off, sign-in error

const VAULT = "Vault CRM";
const LEGACY = "Legacy CRM";

test("admin: turn the client metadata URL off for one connector, and see a connector members cannot sign in to", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";
  const admin = await apiAs(ADMIN);
  await removeServers(admin, [VAULT, LEGACY]);
  try {
    // A connector whose authorization server publishes no RFC 9728 metadata: the connect attempt recorded `error`.
    const legacy = await admin.post("/api/v1/mcp-servers", {
      data: {
        name: LEGACY,
        transport: "streamable-http",
        url: "https://legacy.acme.example/mcp",
        authMode: "per_member_oauth",
      },
    });
    expect(legacy.ok(), "create Legacy").toBe(true);
    await asSuperuser("update app.mcp_servers set oauth_status = 'error' where name = $1", [LEGACY]);

    const boss = await openAs(browser, ADMIN, project);
    const page = boss.page;
    // The e2e stack is plain http on loopback: the list says the instance serves a client metadata document.
    const METADATA_URL = "https://ocw.acme.example/api/v1/connectors/oauth/client-metadata.json";
    await page.route("**/api/v1/mcp-servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const res = await route.fetch();
      const json = (await res.json()) as ListJson;
      if (json.oauth) json.oauth = { ...json.oauth, clientMetadataUrl: METADATA_URL, oauthAvailable: true };
      await route.fulfill({ response: res, json });
    });
    const bodies: Array<{ method: string; body: Record<string, unknown> }> = [];
    page.on("request", (r) => {
      if (
        (r.method() === "POST" || r.method() === "PATCH") &&
        /\/api\/v1\/mcp-servers(\/[^/]+)?$/u.test(r.url())
      ) {
        bodies.push({
          method: r.method(),
          body: JSON.parse(r.postData() ?? "{}") as Record<string, unknown>,
        });
      }
    });
    await page.goto(`${BASE_URL}/settings/mcp-servers`);

    // ---- the sign-in error explains itself on the card
    const legacyCard = serverCard(page, LEGACY);
    await expect(legacyCard.getByTestId("mcp-oauth-status")).toHaveText("Sign-in error");
    await expect(legacyCard.getByTestId("mcp-signin-error-detail")).toContainText(
      "Members can't sign in to Legacy CRM: its sign-in doesn't follow the MCP authorization spec Tandem needs",
    );
    await legacyCard.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-signin-error-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-list"]');

    // ---- the switch: on by default, under the client metadata URL
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByTestId("mcp-name").fill(VAULT);
    await dialog.getByTestId("mcp-url").fill("https://vault.acme.example/mcp");
    await dialog.getByTestId("mcp-auth-mode-per_member_oauth").click();
    await expect(dialog.getByTestId("mcp-client-metadata-url")).toHaveValue(METADATA_URL);
    const cimd = dialog.getByTestId("mcp-oauth-cimd-switch");
    await expect(cimd).toBeChecked();
    await expect(dialog.getByTestId("mcp-oauth-cimd")).toContainText(
      "Turn this off if Vault CRM's sign-in can't reach this workspace",
    );
    await cimd.click();
    await expect(cimd).not.toBeChecked();
    await dialog.getByTestId("mcp-oauth-cimd").scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-auth-cimd-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the sign-in dialog with the CIMD switch");
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();
    expect(bodies.at(-1)).toMatchObject({ method: "POST", body: { name: VAULT, oauthUseCimd: false } });
    expect((await serverNamed(admin, VAULT)) as unknown as { oauthUseCimd: boolean }).toMatchObject({
      oauthUseCimd: false,
    });

    // ---- editing shows it off; turning it back on sends only that change
    await serverCard(page, VAULT).getByTestId("mcp-edit").click();
    await expect(cimd).not.toBeChecked();
    await cimd.click();
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();
    expect(bodies.at(-1)).toEqual({ method: "PATCH", body: { oauthUseCimd: true } });
    expect((await serverNamed(admin, VAULT)) as unknown as { oauthUseCimd: boolean }).toMatchObject({
      oauthUseCimd: true,
    });
    await boss.context.close();
  } finally {
    await removeServers(admin, [VAULT, LEGACY]).catch(() => undefined);
    await admin.dispose();
  }
});

// ---------------------------------------------------------------- 07.14-12: the dialog's organization modes (D-11)

/** The fake's OAuth-protected MCP server; the API reaches `fake-mcp` through OCW_EGRESS_TEST_HOSTS. */
const OAUTH_MCP_URL = `http://${FAKE_MCP_HOST}/mcp-oauth/mcp`;
/** The e2e fake's pre-registered confidential client (infra/fake-model/server.mjs). */
const CC_CLIENT = "ocw-e2e-cc";
const CC_SECRET = "e2e-cc-secret-canary";
const RECORDS = "Acme Records";
const RECORDS_RENAMED = "Acme Records Prod";
const BILLING = "Acme Billing";
const CC_SERVERS = [RECORDS, RECORDS_RENAMED, BILLING];

/** Every request the page sends to `pattern` with `method`, with its JSON body. */
function captureBodies(page: Page, method: string, pattern: RegExp): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  page.on("request", (r) => {
    if (r.method() === method && pattern.test(new URL(r.url()).pathname)) {
      bodies.push(JSON.parse(r.postData() ?? "{}") as Record<string, unknown>);
    }
  });
  return bodies;
}

test("admin: client credentials in the dialog, saved, edited and refused, at both widths and themes", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake OAuth MCP server) is set by scripts/e2e-isolated.sh").not.toBe(
    "",
  );
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const admin = await apiAs(ADMIN);
  await removeServers(admin, CC_SERVERS);
  try {
    const boss = await openAs(browser, ADMIN, info.project.name);
    const page = boss.page;
    const puts = captureBodies(page, "PUT", /\/org-connection\/client-credentials$/u);
    const creates = captureBodies(page, "POST", /^\/api\/v1\/mcp-servers$/u);
    await page.goto(`${BASE_URL}/settings/mcp-servers`);

    // ---- Add server → Client credentials: client ID, write-only secret, optional Token URL and the shared Scopes
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByTestId("mcp-name").fill(RECORDS);
    await dialog.getByTestId("mcp-url").fill(OAUTH_MCP_URL);
    await dialog.getByTestId("mcp-auth-mode-org_client_credentials").click();
    await expect(dialog.getByTestId("mcp-auth-mode-org_client_credentials").locator("input")).toBeChecked();
    const fields = dialog.getByTestId("mcp-cc-fields");
    await expect(fields).toBeVisible();
    await expect(fields.getByTestId("mcp-cc-client-id")).toHaveValue("");
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveValue("");
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveAttribute("type", "password");
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveAttribute("autocomplete", "new-password");
    await expect(fields.getByTestId("mcp-cc-token-url")).toHaveValue("");
    await expect(fields).toContainText("Leave empty to use the server's published sign-in information.");
    await expect(fields).toContainText("Write-only. Never shown again.");
    await expect(fields.getByTestId("mcp-oauth-scopes")).toBeVisible();
    await expect(dialog.getByTestId("mcp-add-header")).toHaveCount(0);
    await expect(dialog.getByTestId("mcp-auth-explanation")).toContainText(
      `Tandem gets tokens from ${RECORDS}'s sign-in server with this client ID and secret.`,
    );

    // ---- client-side checks: both fields, and a Token URL that is neither https nor this server's own address
    await dialog.getByTestId("mcp-save").click();
    await expect(fields).toContainText("Enter the client ID");
    await expect(fields).toContainText("Enter the client secret");
    await fields.getByTestId("mcp-cc-token-url").fill("http://tokens.acme.example/token");
    await dialog.getByTestId("mcp-save").click();
    await expect(fields).toContainText("Use an https address (or this server's own address)");
    await fields.getByTestId("mcp-cc-token-url").fill("");
    expect(creates).toEqual([]);
    await fields.getByTestId("mcp-cc-client-id").fill(CC_CLIENT);
    await fields.getByTestId("mcp-cc-client-secret").fill(CC_SECRET);
    await fields.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-org-cc-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the client-credentials dialog");

    // ---- one Save: the server, then its credentials; the row turns Ready with the fake's tools
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ name: RECORDS, authMode: "org_client_credentials", headers: [] });
    expect(JSON.stringify(creates[0])).not.toContain(CC_SECRET);
    expect(puts).toEqual([{ clientId: CC_CLIENT, clientSecret: CC_SECRET }]);
    const card = serverCard(page, RECORDS);
    await expect(card.getByTestId("mcp-auth-badge")).toHaveText("Client credentials");
    await expect(card.getByTestId("mcp-status")).toHaveText("Ready");
    await expect(card).toContainText("3 tools");
    const row = card.getByTestId("mcp-org-connection");
    await expect(row).toHaveAttribute("data-status", "connected");
    await expect(row.getByTestId("mcp-org-account")).toHaveText(
      `Client ${CC_CLIENT} · by ${ADMIN.name} · just now`,
    );
    expect(await page.content()).not.toContain(CC_SECRET);

    // ---- Edit: the secret is never shown, only "Secret set" + Replace; a rename sends no credentials call
    await card.getByTestId("mcp-edit").click();
    await expect(fields.getByTestId("mcp-cc-client-id")).toHaveValue(CC_CLIENT);
    await expect(fields.getByTestId("mcp-cc-secret-stored")).toContainText("Secret set");
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveCount(0);
    await fields.getByTestId("mcp-cc-secret-replace").click();
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveValue("");
    await fields.getByTestId("mcp-cc-secret-keep").click();
    await expect(fields.getByTestId("mcp-cc-client-secret")).toHaveCount(0);
    await dialog.getByTestId("mcp-name").fill(RECORDS_RENAMED);
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden();
    await expect(serverCard(page, RECORDS_RENAMED).getByTestId("mcp-org-connection")).toHaveAttribute(
      "data-status",
      "connected",
    );
    expect(puts).toHaveLength(1);

    // ---- a refused grant: the server exists, the dialog stays open with the failed step and its fix line
    await page.getByTestId("mcp-add").first().click();
    await dialog.getByTestId("mcp-name").fill(BILLING);
    await dialog.getByTestId("mcp-url").fill(OAUTH_MCP_URL);
    await dialog.getByTestId("mcp-auth-mode-org_client_credentials").click();
    await fields.getByTestId("mcp-cc-client-id").fill(CC_CLIENT);
    await fields.getByTestId("mcp-cc-client-secret").fill("e2e-wrong-secret");
    await dialog.getByTestId("mcp-save").click();
    const formError = dialog.getByTestId("mcp-form-error");
    await expect(formError).toContainText("Client credentials failed at: Token.", { timeout: 30_000 });
    await expect(formError).toContainText(
      "The provider didn't finish the sign-in. Check the client ID and secret, then try again.",
    );
    await expect(dialog).toBeVisible();
    // Saved already: Save again retries the credentials only, it never adds the server twice.
    await dialog.getByTestId("mcp-save").click();
    await expect(formError).toContainText("Client credentials failed at: Token.");
    expect(puts).toHaveLength(3);
    expect(creates).toHaveLength(2);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    const billing = serverCard(page, BILLING);
    await expect(billing).toHaveCount(1);
    await expect(billing.getByTestId("mcp-auth-failure")).toHaveAttribute(
      "data-code",
      "token_exchange_failed",
    );
    await expect(billing.getByTestId("mcp-org-connection")).toHaveAttribute("data-status", "not_connected");

    // ---- the right secret from Edit clears the failure and connects
    await billing.getByTestId("mcp-edit").click();
    // Nothing was stored for a refused client: its fields start empty.
    await expect(fields.getByTestId("mcp-cc-secret-stored")).toHaveCount(0);
    await expect(fields.getByTestId("mcp-cc-client-id")).toHaveValue("");
    await fields.getByTestId("mcp-cc-client-id").fill(CC_CLIENT);
    await fields.getByTestId("mcp-cc-client-secret").fill(CC_SECRET);
    await dialog.getByTestId("mcp-save").click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    await expect(billing.getByTestId("mcp-org-connection")).toHaveAttribute("data-status", "connected");
    await expect(billing.getByTestId("mcp-auth-failure")).toHaveCount(0);
    expect(await page.content()).not.toContain(CC_SECRET);
    await boss.context.close();
  } finally {
    await removeServers(admin, CC_SERVERS).catch(() => undefined);
    await admin.dispose();
  }
});

const DRIVE = "Acme Drive";
const PAYROLL = "Acme Payroll";
const ORG_SERVERS = [DRIVE, PAYROLL];
/** The five cards in PD-12 order: the organization's own account first, then each member's. */
const MODE_ORDER = [
  "mcp-auth-mode-org_secret",
  "mcp-auth-mode-org_oauth",
  "mcp-auth-mode-org_client_credentials",
  "mcp-auth-mode-per_member_oauth",
  "mcp-auth-mode-per_member_secret",
];
const CARD_COPY: Record<string, [string, string]> = {
  org_secret: ["Organization headers", "Fixed headers, like an API key"],
  org_oauth: ["Organization sign-in", "An admin signs in once for everyone"],
  org_client_credentials: ["Client credentials", "A client ID and secret, no browser sign-in"],
  per_member_oauth: ["Member sign-in", "Each person signs in with their own account"],
  per_member_secret: ["Member key", "Each person pastes their own key"],
};

/** Seeds the organization's connection on a server (UI state only: no token is sealed, ids and labels only). */
async function seedOrgConnection(serverId: string, method: "oauth" | "client_credentials") {
  await asSuperuser(
    `insert into app.connector_accounts
       (organization_id, server_id, custody, method, audience_kind, label, label_key, aad_form, status, account_label,
        client_id)
     select organization_id, id, 'org', $2, 'company', 'Company', 'company', 3, 'connected', $3, $4
       from app.mcp_servers where id = $1`,
    [
      serverId,
      method,
      method === "oauth" ? "ops@acme.example" : null,
      method === "oauth" ? null : "ocw-payroll",
    ],
  );
}

test("admin: five grouped modes with their reasons, the HTTPS notice and the organization's switch confirmation, at both widths and themes", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const admin = await apiAs(ADMIN);
  await removeServers(admin, ORG_SERVERS);
  try {
    // ---- seed: a connected Organization sign-in server, and a client-credentials one the list shows unconnected
    for (const [name, authMode, method] of [
      [DRIVE, "org_oauth", "oauth"],
      [PAYROLL, "org_client_credentials", "client_credentials"],
    ] as const) {
      const res = await admin.post("/api/v1/mcp-servers", {
        data: {
          name,
          transport: "streamable-http",
          url: `https://${name.split(" ")[1]?.toLowerCase()}.acme.example/mcp`,
          authMode,
        },
      });
      expect(res.ok(), `create ${name}: ${await res.text()}`).toBe(true);
      await seedOrgConnection(((await res.json()) as { id: string }).id, method);
    }

    const boss = await openAs(browser, ADMIN, info.project.name);
    const page = boss.page;
    let oauthAvailable = true;
    let payrollStale = false;
    const METADATA_URL = "https://ocw.acme.example/api/v1/connectors/oauth/client-metadata.json";
    await page.route("**/api/v1/mcp-servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const res = await route.fetch();
      const json = (await res.json()) as ListJson & {
        servers: Array<ServerJson & { orgConnection: unknown }>;
      };
      json.sandbox = { available: true, servers: ["everything"] };
      if (json.oauth) json.oauth = { ...json.oauth, clientMetadataUrl: METADATA_URL, oauthAvailable };
      // The list loaded before an admin connected Payroll elsewhere: the PATCH answers 409 org_connection_exists.
      if (payrollStale) for (const s of json.servers) if (s.name === PAYROLL) s.orgConnection = null;
      await route.fulfill({ response: res, json });
    });
    const patches = captureBodies(page, "PATCH", /^\/api\/v1\/mcp-servers\/[^/]+$/u);
    await page.goto(`${BASE_URL}/settings/mcp-servers`);
    await expect(serverCard(page, DRIVE).getByTestId("mcp-org-connection")).toHaveAttribute(
      "data-status",
      "connected",
    );

    // ---- five cards, two groups, PD-12's order and copy at this width
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByTestId("mcp-name").fill("Acme Docs");
    await dialog.getByTestId("mcp-url").fill("https://docs.acme.example/mcp");
    const modes = dialog.getByTestId("mcp-auth-modes");
    await expect(modes.locator("> legend")).toHaveText("Authentication");
    await expect(modes.getByTestId("mcp-auth-group-org").locator("> legend")).toHaveText(
      "For the whole organization",
    );
    await expect(modes.getByTestId("mcp-auth-group-member").locator("> legend")).toHaveText(
      "Each member's own account",
    );
    expect(
      await modes
        .locator('[data-testid^="mcp-auth-mode-"]')
        .evaluateAll((els) => els.map((e) => e.dataset.testid)),
    ).toEqual(MODE_ORDER);
    expect(
      await modes
        .getByTestId("mcp-auth-group-org")
        .locator('[data-testid^="mcp-auth-mode-"]')
        .evaluateAll((els) => els.map((e) => e.dataset.testid)),
    ).toEqual(MODE_ORDER.slice(0, 3));
    for (const [mode, [label, hint]] of Object.entries(CARD_COPY)) {
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`)).toContainText(label);
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`)).toContainText(hint);
    }
    // Reading order on screen: one row per group at 1440, one card per row at 390.
    const boxes = await Promise.all(
      MODE_ORDER.map(async (id) => (await dialog.getByTestId(id).boundingBox()) ?? { x: 0, y: 0 }),
    );
    for (let i = 1; i < boxes.length; i++) {
      const [prev, cur] = [boxes[i - 1], boxes[i]] as [{ x: number; y: number }, { x: number; y: number }];
      const sameRow = !mobile && i !== 3;
      if (sameRow) expect(cur.x, `${MODE_ORDER[i]} right of the previous card`).toBeGreaterThan(prev.x);
      else expect(cur.y, `${MODE_ORDER[i]} below the previous card`).toBeGreaterThan(prev.y);
    }

    // ---- Organization sign-in: the member sign-in fields, and they survive a switch between the two sign-in modes
    await dialog.getByTestId("mcp-auth-mode-org_oauth").click();
    await expect(dialog.getByTestId("mcp-auth-explanation")).toContainText(
      "An admin signs in once with the organization's account. Every member's bots use it wherever organization tools are allowed. The token stays on the server.",
    );
    await expect(dialog.getByTestId("mcp-redirect-uri")).toHaveValue(
      /\/api\/v1\/connectors\/oauth\/callback$/,
    );
    await expect(dialog.getByTestId("mcp-client-metadata-url")).toHaveValue(METADATA_URL);
    await expect(dialog.getByTestId("mcp-oauth-cimd-switch")).toBeChecked();
    await expect(dialog.getByTestId("mcp-add-header")).toHaveCount(0);
    await dialog.getByTestId("mcp-oauth-client-toggle").click();
    await dialog.getByTestId("mcp-oauth-issuer").fill("https://auth.acme.example");
    await dialog.getByTestId("mcp-oauth-client-id").fill("ocw-docs");
    await dialog.getByTestId("mcp-oauth-scopes").fill("docs.read");
    await dialog.getByTestId("mcp-auth-mode-per_member_oauth").click();
    await expect(dialog.getByTestId("mcp-oauth-client-id")).toHaveValue("ocw-docs");
    await dialog.getByTestId("mcp-auth-mode-org_oauth").click();
    await expect(dialog.getByTestId("mcp-oauth-issuer")).toHaveValue("https://auth.acme.example");
    await expect(dialog.getByTestId("mcp-oauth-scopes")).toHaveValue("docs.read");
    await modes.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-org-modes-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the organization sign-in dialog");

    // ---- the stdio sandbox: every account mode needs a remote server; Organization headers stays
    await dialog.getByTestId("mcp-transport-sandboxed-stdio").click();
    await expect(dialog.getByTestId("mcp-auth-mode-org_secret").locator("input")).toBeChecked();
    for (const mode of ["org_oauth", "org_client_credentials", "per_member_oauth", "per_member_secret"]) {
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`).locator("input")).toBeDisabled();
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`)).toContainText("Needs a remote server");
    }
    await expect(dialog.getByTestId("mcp-auth-mode-org_secret").locator("input")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // ---- no HTTPS: both sign-in modes disabled, the notice says how to fix it
    oauthAvailable = false;
    await page.reload();
    await page.getByTestId("mcp-add").first().click();
    for (const mode of ["org_oauth", "per_member_oauth"]) {
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`).locator("input")).toBeDisabled();
      await expect(dialog.getByTestId(`mcp-auth-mode-${mode}`)).toContainText("Needs HTTPS");
    }
    await expect(dialog.getByTestId("mcp-auth-mode-org_client_credentials").locator("input")).toBeEnabled();
    const hint = dialog.getByTestId("mcp-oauth-https-hint");
    await expect(hint).toHaveText(
      "Sign-in needs HTTPS. Run pnpm ocw enable proxy on the server, then reload this page.",
    );
    await hint.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-org-https-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    await page.keyboard.press("Escape");
    oauthAvailable = true;
    await page.reload();

    // ---- leaving Organization sign-in with a connected account: ask first, focus on Cancel, nothing sent
    const drive = serverCard(page, DRIVE);
    await drive.getByTestId("mcp-edit").click();
    await dialog.getByTestId("mcp-auth-mode-org_secret").click();
    await dialog.getByTestId("mcp-save").click();
    const confirm = page.getByTestId("mcp-clear-connections-confirm");
    await expect(confirm).toHaveAttribute("data-kind", "org");
    await expect(confirm).toContainText("Disconnect the organization's account?");
    await expect(confirm).toContainText(
      `Switching ${DRIVE} to Organization headers deletes the organization's saved sign-in. Bots stop using it.`,
    );
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(confirm.getByTestId("mcp-clear-connections-submit")).toHaveText("Switch and disconnect");
    expect(patches).toEqual([]);
    await bothThemes(page, `mcp-org-switch-confirm-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-clear-connections-confirm"]');
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    expect(patches).toEqual([]);
    await dialog.getByTestId("mcp-save").click();
    await confirm.getByTestId("mcp-clear-connections-submit").click();
    await expect(dialog).toBeHidden();
    expect(patches).toEqual([{ authMode: "org_secret", clearConnections: true }]);
    await expect(drive.getByTestId("mcp-org-connection")).toHaveCount(0);
    const driveJson = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
      servers: Array<{ name: string; authMode: string; orgConnection: unknown }>;
    };
    expect(driveJson.servers.find((s) => s.name === DRIVE)).toMatchObject({
      authMode: "org_secret",
      orgConnection: null,
    });

    // ---- fallback: the list says nobody connected Payroll, the API answers 409 org_connection_exists
    payrollStale = true;
    await page.reload();
    patches.length = 0;
    await serverCard(page, PAYROLL).getByTestId("mcp-edit").click();
    await dialog.getByTestId("mcp-auth-mode-org_oauth").click();
    await dialog.getByTestId("mcp-save").click();
    await expect(confirm).toHaveAttribute("data-kind", "org");
    await expect(confirm).toContainText(
      `Switching ${PAYROLL} to Organization sign-in deletes the organization's saved sign-in. Bots stop using it.`,
    );
    await confirm.getByTestId("mcp-clear-connections-submit").click();
    await expect(dialog).toBeHidden();
    expect(patches).toEqual([{ authMode: "org_oauth" }, { authMode: "org_oauth", clearConnections: true }]);
    payrollStale = false;
    await boss.context.close();
  } finally {
    await removeServers(admin, ORG_SERVERS).catch(() => undefined);
    await admin.dispose();
  }
});

const ACME_NOTES = "Acme Notes";
/** The fake's issuer and its pre-registered public client (redirect = this run's API callback). */
const FAKE_ISSUER = `http://${FAKE_MCP_HOST}/mcp-oauth`;
const FAKE_PUBLIC_CLIENT = "ocw-e2e";

async function fakeOAuthScenario(s: Record<string, unknown>) {
  const res = await fetch(`${FAKE_URL}/mcp-oauth/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(s),
  });
  expect(res.ok, "fake scenario").toBe(true);
}

test("admin: Test sign-in explains OAuth before saving, at both widths and themes", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake OAuth MCP server) is set by scripts/e2e-isolated.sh").not.toBe(
    "",
  );
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const admin = await apiAs(ADMIN);
  await removeServers(admin, [ACME_NOTES]);
  const boss = await openAs(browser, ADMIN, info.project.name);
  try {
    const page = boss.page;
    await boss.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
    // The e2e stack is plain http on loopback: the list says the instance serves a client metadata document, and later
    // that it tells providers to return to another host than the one this page is on.
    const METADATA_URL = "https://ocw.acme.example/api/v1/connectors/oauth/client-metadata.json";
    let redirectOverride: string | null = null;
    await page.route("**/api/v1/mcp-servers", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const res = await route.fetch();
      const json = (await res.json()) as ListJson;
      if (json.oauth) {
        json.oauth = {
          ...json.oauth,
          clientMetadataUrl: METADATA_URL,
          ...(redirectOverride ? { redirectUri: redirectOverride } : {}),
        };
      }
      await route.fulfill({ response: res, json });
    });
    // Slow the answer a little so the busy label can be seen.
    await page.route("**/api/v1/connectors/oauth-test", async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.fallback();
    });
    const tests = captureBodies(page, "POST", /^\/api\/v1\/connectors\/oauth-test$/u);
    await page.goto(`${BASE_URL}/settings/mcp-servers`);

    // ---- Organization sign-in with the fake's pre-registered client: every step but the token one is ok
    await page.getByTestId("mcp-add").first().click();
    const dialog = page.getByTestId("mcp-server-dialog");
    await dialog.getByTestId("mcp-name").fill(ACME_NOTES);
    await dialog.getByTestId("mcp-url").fill(OAUTH_MCP_URL);
    await dialog.getByTestId("mcp-auth-mode-org_oauth").click();
    await expect(dialog.getByTestId("mcp-public-url-warning")).toHaveCount(0);
    await dialog.getByTestId("mcp-oauth-client-toggle").click();
    await dialog.getByTestId("mcp-oauth-issuer").fill(FAKE_ISSUER);
    await dialog.getByTestId("mcp-oauth-client-id").fill(FAKE_PUBLIC_CLIENT);
    const run = dialog.getByTestId("mcp-auth-test");
    await expect(run).toHaveText("Test sign-in");
    await run.click();
    await expect(run).toHaveText("Testing…");
    const result = dialog.getByTestId("mcp-auth-test-result");
    const steps = result.getByTestId("mcp-auth-test-step");
    await expect(steps).toHaveCount(7);
    expect(await steps.evaluateAll((els) => els.map((e) => `${e.dataset.step}:${e.dataset.status}`))).toEqual(
      [
        "public_url:ok",
        "discovery:ok",
        "issuer:ok",
        "endpoints:ok",
        "pkce:ok",
        "client_registration:ok",
        "token:skipped",
      ],
    );
    await expect(result).toContainText(`${ACME_NOTES}'s sign-in looks ready. Save, then Connect.`);
    await expect(steps.first()).toContainText("This workspace's address");
    await expect(result.getByTestId("mcp-auth-test-fix")).toHaveCount(0);
    expect(tests.at(-1)).toMatchObject({
      url: OAUTH_MCP_URL,
      authMode: "org_oauth",
      oauthClient: { issuer: FAKE_ISSUER, clientId: FAKE_PUBLIC_CLIENT },
      pageOrigin: new URL(BASE_URL).origin,
    });
    // The copy fields sit under the result, with labelled copy buttons that announce the copy.
    const redirect = dialog.getByTestId("mcp-redirect-uri");
    expect((await redirect.boundingBox())?.y ?? 0).toBeGreaterThan((await result.boundingBox())?.y ?? 0);
    const liveOf = (id: string) => dialog.getByTestId(id).locator("xpath=..").locator('[aria-live="polite"]');
    await dialog.getByRole("button", { name: "Copy redirect URI" }).click();
    await expect(liveOf("mcp-redirect-uri")).toHaveText("Copied");
    await dialog.getByRole("button", { name: "Copy client metadata URL" }).click();
    await expect(liveOf("mcp-client-metadata-url")).toHaveText("Copied");
    await expect(dialog.getByTestId("mcp-cimd-hint")).toHaveText(
      `If ${ACME_NOTES}'s sign-in can't load this address (a firewall, Cloudflare bot protection or Access in front of this workspace), allow this path or turn off the client metadata URL.`,
    );
    await result.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-org-test-ok-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    if (mobile) await expectTouchTargets(dialog.locator("form"), "the dialog with the Test sign-in result");

    // ---- no automatic registration and no client: the step, its label and the fix line
    await fakeOAuthScenario({ no_registration: true });
    await dialog.getByTestId("mcp-oauth-issuer").fill("");
    await dialog.getByTestId("mcp-oauth-client-id").fill("");
    await run.click();
    await expect(result.locator('[data-step="client_registration"]')).toHaveAttribute(
      "data-status",
      "failed",
      {
        timeout: 30_000,
      },
    );
    await expect(result.locator('[data-step="token"]')).toHaveAttribute("data-status", "skipped");
    await expect(result).toContainText("Sign-in fails at: Client registration");
    await expect(result.getByTestId("mcp-auth-test-fix")).toHaveText(
      `${ACME_NOTES} doesn't let Tandem register itself. Create an OAuth app at the provider with the redirect URI below, then enter its client ID and secret under Pre-registered client.`,
    );
    await result.scrollIntoViewIfNeeded();
    await bothThemes(page, `mcp-org-test-fail-${tag}`);
    await a11yBothThemes(page, '[data-testid="mcp-server-dialog"]');
    await fakeOAuthScenario({});

    // ---- client credentials: a wrong secret fails at Token with its fix line; the right one gets a token
    await dialog.getByTestId("mcp-auth-mode-org_client_credentials").click();
    await expect(result).toHaveCount(0);
    const fields = dialog.getByTestId("mcp-cc-fields");
    await fields.getByTestId("mcp-cc-client-id").fill(CC_CLIENT);
    await fields.getByTestId("mcp-cc-client-secret").fill("e2e-wrong-secret");
    await run.click();
    await expect(result.locator('[data-step="token"]')).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await expect(result).toContainText("Sign-in fails at: Token");
    await expect(result.getByTestId("mcp-auth-test-fix")).toHaveText(
      "The provider didn't finish the sign-in. Check the client ID and secret, then try again.",
    );
    const panelHtml = () => dialog.getByTestId("mcp-auth-test-panel").evaluate((el) => el.outerHTML);
    for (const text of ["fake:", "invalid_client", "error_description", CC_SECRET, "e2e-wrong-secret"]) {
      expect(await panelHtml(), text).not.toContain(text);
    }
    await fields.getByTestId("mcp-cc-client-secret").fill(CC_SECRET);
    await run.click();
    await expect(result).toContainText(`${ACME_NOTES} issued a token. Save to use it.`, { timeout: 30_000 });
    await expect(result.locator('[data-step="token"]')).toHaveAttribute("data-status", "ok");
    expect(await panelHtml()).not.toContain(CC_SECRET);
    expect(tests.at(-1)).toMatchObject({
      authMode: "org_client_credentials",
      clientCredentials: { clientId: CC_CLIENT, clientSecret: CC_SECRET },
    });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // ---- the workspace tells providers another host than the page's: the warning names both
    redirectOverride = "http://ocw-internal.acme.example:4290/api/v1/connectors/oauth/callback";
    await page.reload();
    await page.getByTestId("mcp-add").first().click();
    await dialog.getByTestId("mcp-name").fill(ACME_NOTES);
    await dialog.getByTestId("mcp-url").fill(OAUTH_MCP_URL);
    await dialog.getByTestId("mcp-auth-mode-org_oauth").click();
    await expect(dialog.getByTestId("mcp-public-url-warning")).toHaveText(
      `This workspace tells providers to return to ocw-internal.acme.example, but you opened it at ${new URL(BASE_URL).hostname}. Set OCW_PUBLIC_API_URL to this workspace's public HTTPS address (pnpm ocw enable proxy), then reload.`,
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    // Nothing was saved by any test.
    const list = (await (await admin.get("/api/v1/mcp-servers")).json()) as ListJson;
    expect(list.servers.map((s) => s.name)).not.toContain(ACME_NOTES);
  } finally {
    await fakeOAuthScenario({}).catch(() => undefined);
    await boss.context.close();
    await removeServers(admin, [ACME_NOTES]).catch(() => undefined);
    await admin.dispose();
  }
});
