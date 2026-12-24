import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { freshNamedAgent } from "../support/agent-section";
import { clearApprovalPolicies, clearPendingApprovals, setApprovalPolicy } from "../support/approvals";
import { waitBotReady } from "../support/automations";
import {
  FAKE_MCP_HOST,
  FAKE_URL,
  freshTeamBot,
  openAgentSettings,
  openPersonalAgentChat,
} from "../support/bot-tools";
import { cellToken } from "../support/cell-token";
import { messageRow, openMessageActions } from "../support/chat";
import { FakeCellPlugin, type MentionPayload } from "../support/fake-cell-plugin";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { localDay, openNew, openScheduled } from "../support/scheduled";
import { ERP_TOKEN, ERP_URL, removeConnector } from "../support/watched";
import { ADMIN, API_URL } from "./env";

const ERP_NAME = "Consent ERP";
/** The ordinary fake MCP marks write_note destructive. Probe the ERP's append-only add_note
 * and keep its destructive update_record as a negative control. */
async function noteServer(admin: APIRequestContext) {
  await removeConnector(admin, ERP_NAME);
  const probe = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: false,
    hostMap: { [FAKE_MCP_HOST]: new URL(FAKE_URL).host },
  });
  await probe.start();
  try {
    const created = await admin.post("/api/v1/mcp-servers", {
      data: {
        name: ERP_NAME,
        transport: "streamable-http",
        url: ERP_URL,
        headers: [{ name: "Authorization", value: `Bearer ${ERP_TOKEN}` }],
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const server = (await created.json()) as { id: string; safeName: string };
    await expect
      .poll(
        async () => {
          const data = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
            servers: Array<{ id: string; status: string; tools: { name: string }[] }>;
          };
          const found = data.servers.find((s) => s.id === server.id);
          return found?.status === "ready" ? found.tools.map((t) => t.name) : [];
        },
        { timeout: 30_000 },
      )
      .toEqual(expect.arrayContaining(["add_note", "update_record"]));
    return { safeName: server.safeName, serverId: server.id };
  } finally {
    await probe.stop();
  }
}

async function review(page: Page, selector: string, name: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expectNoSidewaysScroll(page, name);
    await expectNoSeriousA11y(page, selector);
    await expectTouchTargets(page, selector);
  }
  const section = page.locator(selector).first();
  await (selector.includes("approval-policies") ? page.getByTestId("approval-statistics") : section).evaluate(
    (el) => el.scrollIntoView({ block: "center" }),
  );
  await captureReview(page, name);
}

/** ADR-0067, two independently signed-in surfaces. A simulated prediction never executes the call. */
test("an exact hour grant closes both screens, repeats and can be revoked immediately", async ({
  browser,
}, info) => {
  test.setTimeout(210_000);
  const project = info.project.name;
  const other = project === "desktop" ? "mobile" : "desktop";
  const width = project === "desktop" ? 1440 : 390;
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const api = await apiAs(SAM);
  const { safeName, serverId } = await noteServer(admin);
  const name = `Consent ${width}`;
  const bot = await freshTeamBot(admin, name);
  const tool = `${safeName}__add_note`;
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: true,
    autoDone: true,
  });
  const sam = await openAs(browser, SAM, project);
  const second = await openAs(browser, SAM, other);
  const { page } = sam;
  try {
    await clearApprovalPolicies(admin);
    await clearPendingApprovals(api);
    const grant = await admin.patch(`/api/v1/agents/${bot}/capabilities`, {
      data: { tools: [{ sourceKind: "mcp", sourceId: serverId, tool }] },
    });
    expect(grant.ok(), await grant.text()).toBe(true);
    const dm = await api.post(`/api/v1/agents/${bot}/dm`);
    expect(dm.ok()).toBe(true);
    const { dmId } = (await dm.json()) as { dmId: string };
    await setApprovalPolicy(admin, {
      scopeUnitId: null,
      toolPattern: tool,
      mode: "always",
      approverKind: "requester",
      reusableScopes: ["task", "hour", "always"],
    });
    await cell.start();
    await page.goto(`${BASE_URL}/chat/dm/${dmId}`);
    const ask = async () => {
      const box = page.getByTestId("composer");
      await box.fill(`Save this [[call add_note {"id":"SO-10442","text":"Delivery at noon ${width}"}]]`);
      await box.press("Enter");
    };
    const replies = (result: string) =>
      page
        .locator('[data-testid="message"][data-author-kind="agent"]')
        .filter({ hasText: `Tool ${tool}: ${result}` });
    await ask();
    await expect(replies("approval_required")).toHaveCount(1, { timeout: 30_000 });
    const card = page.locator('[data-testid="agent-card"][data-kind="approval"]').last();
    await expect(card.getByTestId("agent-card-status")).toHaveText("Pending");
    await second.page.goto(`${BASE_URL}/agent/approvals`);
    const item = second.page.getByTestId("approval-item").filter({ hasText: name });
    await expect(item).toBeVisible({ timeout: 15_000 });
    const id = await item.getAttribute("data-id");
    expect(id).toBeTruthy();
    await card.getByTestId("agent-card-approve").click();
    const dialog = page.getByTestId("agent-card-confirm");
    await expect(dialog.getByRole("radio", { name: "Once" })).toBeChecked();
    await expect(dialog.getByRole("radio", { name: "This task" })).toHaveCount(0);
    await expect(dialog.getByTestId("approval-prediction")).toContainText("Simulation only");
    await dialog.getByText("For 1 hour", { exact: true }).click();
    await expect(dialog.getByRole("radio", { name: "For 1 hour" })).toBeChecked();
    expect(cell.grantReruns).toEqual([]);
    await review(page, '[data-testid="agent-card-confirm"]', `approval-hour-${width}`);
    await dialog.getByTestId("agent-card-confirm-submit").click();
    await expect(item).toHaveCount(0, { timeout: 20_000 });
    await expect(card.getByTestId("agent-card-status")).toHaveText("Used", { timeout: 20_000 });
    await expect(replies("allowed")).toHaveCount(1, { timeout: 20_000 });
    await ask();
    await expect(replies("allowed")).toHaveCount(2, { timeout: 20_000 });
    expect(cell.grantReruns).toHaveLength(1);
    await second.page.getByRole("tab", { name: "Permissions" }).click();
    const permissions = second.page.getByTestId("my-approval-permissions");
    const revoke = permissions.getByRole("button", { name: /Revoke add_note/ });
    await expect(revoke).toBeVisible();
    await review(
      second.page,
      '[data-testid="my-approval-permissions"]',
      `approval-revoke-${width === 390 ? 1440 : 390}`,
    );
    await revoke.click();
    await expect(revoke).toHaveCount(0);
    await ask();
    await expect(replies("approval_required")).toHaveCount(2, { timeout: 20_000 });
    await page.goto(`${BASE_URL}/approvals/${id}`);
    const outcome = page.getByTestId("approval-outcome");
    await outcome.getByRole("button", { name: "I edited the result" }).click();
    await outcome.getByRole("button", { name: "Record outcome" }).click();
    await expect(outcome).toContainText("You reported editing the result.");
    await page.goto(`${BASE_URL}/agent/approvals`);
    await page.getByRole("tab", { name: "Reliability" }).click();
    await expect(page.getByTestId("approval-outcomes")).toContainText("Update records");
    await review(page, '[data-testid="my-approval-reliability"]', `approval-reliability-${width}`);
    expect((await api.get("/api/v1/approval-statistics")).status()).toBe(403);
    const settings = await openAs(browser, ADMIN, project);
    try {
      await settings.page.goto(`${BASE_URL}/settings/approval-policies`);
      await settings.page.getByTestId("approval-statistics").click();
      const grouping = settings.page.getByRole("combobox", { name: "Group by" });
      await grouping.selectOption("bot");
      await expect(settings.page.getByRole("rowheader", { name, exact: true })).toBeVisible();
      await review(settings.page, '[data-testid="approval-policies"]', `approval-report-${width}`);
      await grouping.selectOption("work_zone");
      await expect(settings.page.getByText(/Only sessions you can read/)).toBeVisible();
    } finally {
      await settings.context.close();
    }
  } finally {
    await sam.context.close();
    await second.context.close();
    await cell.stop();
    await clearPendingApprovals(api);
    await clearApprovalPolicies(admin);
    await removeConnector(admin, ERP_NAME);
    await api.dispose();
    await admin.dispose();
  }
});

test("an owner tightens a connector rule and selects only an offered tool for one task", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const project = info.project.name;
  const width = project === "desktop" ? 1440 : 390;
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const api = await apiAs(SAM);
  const { safeName, serverId } = await noteServer(admin);
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: cellToken(),
    autoAck: true,
    autoReply: true,
    autoDone: true,
  });
  const sam = await openAs(browser, SAM, project);
  const { page } = sam;
  const tool = `${safeName}__add_note`;
  let automationId = "";
  const original = await admin.get("/api/v1/mcp-servers");
  const config = (
    (await original.json()) as { servers: Array<{ id: string; personalAllowed: boolean }> }
  ).servers.find((s) => s.id === serverId);
  expect(config).toBeDefined();
  try {
    await clearApprovalPolicies(admin);
    const changed = await admin.patch(`/api/v1/mcp-servers/${serverId}`, { data: { personalAllowed: true } });
    expect(changed.ok(), await changed.text()).toBe(true);
    const agent = await freshNamedAgent(api, samId, "Helena", "rose");
    const grant = await api.patch(`/api/v1/agents/${agent.id}/capabilities`, {
      data: {
        tools: [tool, `${safeName}__update_record`].map((t) => ({
          sourceKind: "mcp",
          sourceId: serverId,
          tool: t,
        })),
      },
    });
    expect(grant.ok(), await grant.text()).toBe(true);
    await cell.start();
    await waitBotReady(api, agent.id);
    await openPersonalAgentChat(page, agent.id, agent.dmId);
    const sheet = await openAgentSettings(page);
    await sheet
      .locator('[data-testid="tool-source"][data-source="Consent ERP"]')
      .getByTestId("tool-source-details")
      .click();
    const choices = page.getByTestId("connector-preferences");
    await choices.locator("summary").press("Enter");
    const destructive = choices.getByRole("combobox", { name: "update_record" });
    await expect(destructive.locator('option[value="allow"]')).toHaveCount(0);
    await expect(destructive.locator("option:checked")).toHaveText("Default · Ask");
    const select = choices.getByRole("combobox", { name: "add_note" });
    await expect(select).toHaveValue("default");
    const change = async (value: string) => {
      const result = page.waitForResponse(
        (r) =>
          r.url().endsWith(`/agents/${agent.id}/connectors/${serverId}/approval`) &&
          r.request().method() === "PUT",
      );
      await select.selectOption(value);
      const response = await result;
      expect(response.ok(), await response.text()).toBe(true);
      await expect(select).toHaveValue(value);
    };
    await change("ask");
    await review(page, '[data-testid="connector-preferences"]', `approval-connect-${width}`);
    const options = () => api.get(`/api/v1/automations/tool-choices?agentId=${agent.id}`);
    const before = await options();
    expect(before.ok(), await before.text()).toBe(true);
    expect((await before.json()).tools).not.toContainEqual(expect.objectContaining({ tool }));
    await change("default");
    await setApprovalPolicy(admin, {
      scopeUnitId: null,
      toolPattern: tool,
      mode: "always",
      approverKind: "requester",
      reusableScopes: ["task"],
    });
    await openScheduled(page, agent.id);
    const editor = await openNew(page, "task");
    await editor.getByTestId("automation-name-input").fill(`Inventory reminder ${width}`);
    await editor.getByTestId("automation-instructions").fill("Record this week's inventory count.");
    await editor.locator('[data-testid="when-kind"] label[data-value="once"]').click();
    await editor.getByTestId("once-date").fill(localDay("UTC", 3));
    await editor.getByTestId("once-time").fill("12:30");
    const check = editor.locator(`[data-testid="schedule-tool"][value="${tool}"]`);
    await expect(check).not.toBeChecked();
    await check.check();
    await expect(editor.getByTestId("schedule-tool")).toHaveCount(1);
    await review(page, '[data-testid="scheduled-tool-choices"]', `approval-task-${width}`);
    const result = page.waitForResponse(
      (r) => r.url().endsWith("/api/v1/automations") && r.request().method() === "POST",
    );
    await editor.getByTestId("automation-submit").click();
    const response = await result;
    expect(response.status(), await response.text()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({ preapprovedTools: [tool] });
    const { automation } = (await response.json()) as {
      automation: { id: string; preapprovedTools: string[] };
    };
    automationId = automation.id;
    expect(automation.preapprovedTools).toEqual([tool]);
    await expect(editor).toBeHidden();
  } finally {
    if (automationId) await api.post(`/api/v1/automations/${automationId}/cancel`);
    await sam.context.close();
    await cell.stop();
    await clearApprovalPolicies(admin);
    await admin.patch(`/api/v1/mcp-servers/${serverId}`, {
      data: { personalAllowed: config?.personalAllowed ?? false },
    });
    await removeConnector(admin, ERP_NAME);
    await api.dispose();
    await admin.dispose();
  }
});

test("a bot acknowledges the current message and sees a thumb only on the next human turn", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const project = info.project.name;
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  const api = await apiAs(SAM);
  const id = await freshTeamBot(admin, "Listener");
  const dm = await api.post(`/api/v1/agents/${id}/dm`);
  expect(dm.ok()).toBe(true);
  const { dmId } = (await dm.json()) as { dmId: string };
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: false });
  const { context, page } = await openAs(browser, SAM, project);
  try {
    await cell.start();
    await waitBotReady(admin, id);
    await page.goto(`${BASE_URL}/chat/dm/${dmId}`);
    const send = async (text: string) => {
      const box = page.getByTestId("composer");
      await box.fill(text);
      await box.press("Enter");
      const event = await cell.waitFor(
        (e) => e.type === "agent.mention.v1" && (e.data.message as { text?: string })?.text === text,
        20_000,
      );
      return event.data as unknown as MentionPayload & { reactionSignals?: unknown[] };
    };
    const turn = await send("Can you check the notes?");
    expect(turn.turn?.tools).toContain("ocw_react");
    const reaction = await cell.request("POST", "/reactions", {
      eventId: turn.eventId,
      agentId: id,
      emoji: "👀",
    });
    expect(reaction.body).toEqual({ ok: true });
    await expect(messageRow(page, turn.message.id).getByTestId("agent-acknowledged")).toBeVisible();
    const reply = await cell.reply(turn, "The notes are ready.");
    await cell.turnDone(turn, "replied");
    const feedback = async () => {
      const actions = await openMessageActions(page, reply.messageId, project);
      await expect(actions.getByTestId("quick-reaction")).toHaveCount(0);
      await expect(actions.getByTestId("add-reaction")).toHaveCount(0);
      if (project === "mobile") return actions.getByTestId("response-helpful");
      await actions.getByTestId("message-more").click();
      return page.getByTestId("message-menu").getByTestId("response-helpful");
    };
    const toggle = async (label: string) => {
      const button = await feedback();
      await expect(button).toHaveText(label);
      const response = page.waitForResponse((res) =>
        res.url().includes(`/messages/${reply.messageId}/reactions`),
      );
      await button.click();
      expect((await response).ok()).toBeTruthy();
    };
    await toggle("Helpful");
    await expect(messageRow(page, reply.messageId).getByTestId("reaction-bar")).toHaveCount(0);
    await captureReview(page, `approval-signals-${project === "desktop" ? 1440 : 390}`);
    const next = await send("What comes next?");
    expect(next.reactionSignals).toEqual([
      { messageId: reply.messageId, direction: "up", reactedAt: expect.any(String) },
    ]);
    expect(
      cell.events.filter(
        (e) => e.type === "agent.mention.v1" && (e.data.agent as { id?: string })?.id === id,
      ),
    ).toHaveLength(2);
    await cell.reply(next, "The next step is ready.");
    await cell.turnDone(next, "replied");
    await toggle("Remove “Helpful” feedback");
    const last = await send("Check again.");
    expect(last.reactionSignals).toBeUndefined();
    await cell.reply(last, "Checked.");
    await cell.turnDone(last, "replied");
  } finally {
    await context.close();
    await cell.stop();
    await api.dispose();
    await admin.dispose();
  }
});
