import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { AgentAutomationRunEvent } from "../../packages/contracts/src/agent-channel";
import {
  Automation,
  AutomationRunList,
  CreateAutomationResponse,
  RunAutomationResponse,
} from "../../packages/contracts/src/automations";
import { McpServer } from "../../packages/contracts/src/mcp";
import { NoticeList } from "../../packages/contracts/src/notices";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { startCell } from "../support/agent-section";
import { captureBackground, parsed } from "../support/background-work";
import { FAKE_MCP_HOST, FAKE_URL, freshPersonalBot } from "../support/bot-tools";
import { noticesOf, patchNotice } from "../support/notices";
import { apiRequests, finishedBodies } from "../support/responses";
import { configureAnthropic, HAIKU, modelPerAutomationOn, SONNET, scheduledRow } from "../support/scheduled";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] } });

test("a model refused by current policy explains the repair to the owner without dispatch", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const admin = await apiAs(ADMIN);
  const person = {
    name: "Sam Lee",
    email: `refusal-${info.project.name}@ocw.test`,
    password: randomUUID(),
  };
  const samId = await ensureMember(admin, person, "developer");
  const sam = await apiAs(person);
  const cell = await startCell();
  try {
    const bot = await freshPersonalBot(person, samId);
    await configureAnthropic(admin, [SONNET.modelId, HAIKU.modelId]);
    const selectable = await modelPerAutomationOn(sam);
    const created = await sam.post("/api/v1/automations", {
      data: {
        name: "Morning report",
        agentId: bot.id,
        instructions: "List outstanding reports.",
        trigger: { kind: "schedule", schedule: { cron: "0 8 * * 1", timeZone: "Europe/Madrid" } },
        target: { kind: "dm" },
        dmDelivery: "new_chat",
        maxRunsPerDay: 2,
        ...(selectable ? { model: HAIKU } : {}),
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const {
      automation: { id },
    } = CreateAutomationResponse.parse(await created.json());
    if (!selectable) {
      const updated = await asSuperuser(
        "update app.automations set model_provider=$1, model_id=$2 where id=$3 and agent_id=$4 and run_as_user_id=$5",
        [HAIKU.provider, HAIKU.modelId, id, bot.id, samId],
      );
      expect(updated.rowCount).toBe(1);
    }
    await configureAnthropic(admin, [SONNET.modelId]);
    const run = await sam.post(`/api/v1/automations/${id}/run`);
    expect(run.status(), await run.text()).toBe(202);
    const { runId } = RunAutomationResponse.parse(await run.json());
    await expect
      .poll(async () => (await noticesOf(sam)).filter((n) => n.kind === "automation.model_refused").length, {
        timeout: 30000,
      })
      .toBe(1);
    expect(JSON.stringify(await noticesOf(sam))).not.toContain(HAIKU.modelId);
    expect((await noticesOf(admin)).some((n) => n.kind === "automation.model_refused")).toBe(false);
    expect(
      (await asSuperuser("select status, reason from app.automation_runs where id=$1", [runId])).rows,
    ).toEqual([{ status: "skipped", reason: "model_not_allowed" }]);
    expect(
      (
        await asSuperuser(
          "select seq from app.stream_events where type='agent.automation_run.v1' and payload->'automationRun'->>'runId'=$1",
          [runId],
        )
      ).rowCount,
    ).toBe(0);
    const { page, context } = await openAs(browser, person, info.project.name);
    try {
      await page.goto(`${BASE_URL}/agent/notices`);
      const row = page.getByTestId("notice-row").filter({ hasText: "no longer allowed" });
      const remedy = "Choose an allowed model in Tools → Jobs before the next run.";
      await expect(row).toContainText(remedy);
      await page.reload();
      await expect(row).toContainText(remedy);
      await expect(row).not.toContainText(HAIKU.modelId);
    } finally {
      await context.close();
    }
  } finally {
    await cell.stop();
    await sam.dispose();
    await admin.dispose();
  }
});

async function syntheticProvider(scenario: { revoke_all?: boolean; expires_in?: number }) {
  const res = await fetch(`${FAKE_URL}/mcp-oauth/__scenario`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(scenario),
  });
  expect(res.ok).toBe(true);
}
test("three expired-connection runs pause once, stale repair hides the source and reconnecting leaves Resume to the owner", async ({
  browser,
}, info) => {
  test.setTimeout(180000);
  const admin = await apiAs(ADMIN);
  const actor = {
    name: "Alex Turner",
    email: `recovery-${info.project.name}@ocw.test`,
    password: randomUUID(),
  };
  const userId = await ensureMember(admin, actor, "developer");
  const api = await apiAs(actor);
  const cell = await startCell({ autoReply: false, autoDone: false });
  const { page, context } = await openAs(browser, actor, info.project.name);
  const name = `Booking records ${info.project.name}`;
  const work = "Review bookings";
  const canary = "LEGACY_PRIVATE_LABEL_0732";
  const ownerList = async () =>
    (await parsed(await api.get("/api/v1/me/notices?tab=open"), NoticeList)).items;
  try {
    await syntheticProvider({});
    const { id: agentId } = await freshPersonalBot(actor, userId);
    expect((await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } })).ok()).toBe(
      true,
    );
    const issuer = `http://${FAKE_MCP_HOST}/mcp-oauth`;
    const server = await parsed(
      await admin.post("/api/v1/mcp-servers", {
        data: {
          name,
          transport: "streamable-http",
          url: `${issuer}/mcp`,
          authMode: "per_member_oauth",
          oauthClient: { issuer, clientId: "ocw-e2e" },
          personalAllowed: true,
        },
      }),
      McpServer,
    );
    const connected = () =>
      expect(page.getByTestId("connections-toast-text")).toHaveText(
        `${name} connected. Ask your bot again.`,
        { timeout: 25000 },
      );
    // The catalog belongs to an MCP manager. Each member still uses a
    // separate grant, including the developer who owns the automation.
    const probe = `/api/v1/connectors/${server.id}/probe`;
    const manager = await openAs(browser, ADMIN, info.project.name);
    try {
      await manager.page.goto(`${BASE_URL}/settings/connections`);
      await manager.page.getByTestId(`connector-connect-${server.id}`).click();
      await expect(manager.page.getByTestId("connections-toast-text")).toHaveText(
        `${name} connected. Ask your bot again.`,
        { timeout: 25000 },
      );
      expect((await admin.post(probe)).status()).toBe(200);
    } finally {
      await manager.context.close();
    }
    await syntheticProvider({ expires_in: 1 });
    await page.goto(`${BASE_URL}/settings/connections`);
    await page.getByTestId(`connector-connect-${server.id}`).click();
    await connected();
    expect((await api.post(probe)).status()).toBe(403);
    const capability = await api.patch(`/api/v1/agents/${agentId}/capabilities`, {
      data: {
        tools: [{ sourceKind: "mcp", sourceId: server.id, tool: `${server.safeName}__whoami` }],
      },
    });
    expect(capability.ok()).toBe(true);
    const {
      automation: { id },
    } = await parsed(
      await api.post("/api/v1/automations", {
        data: {
          name: work,
          agentId,
          instructions: "Review booking records.",
          trigger: { kind: "schedule", schedule: { cron: "0 9 * * 2", timeZone: "UTC" } },
          target: { kind: "dm" },
          maxRunsPerDay: 6,
        },
      }),
      CreateAutomationResponse,
    );
    const base = `/api/v1/automations/${id}`;
    const status = async () => (await parsed(await api.get(base), Automation)).status;
    const history = async () =>
      (await parsed(await api.get(`${base}/runs`), AutomationRunList)).runs.map((r) => ({
        id: r.id,
        status: r.status,
        reason: r.reason,
      }));
    const expected = [];
    await syntheticProvider({ revoke_all: true });
    for (let i = 0; i < 3; i++) {
      const { runId } = await parsed(await api.post(`${base}/run`), RunAutomationResponse);
      const ev = await cell.waitFor(
        (e) =>
          e.type === "agent.automation_run.v1" &&
          AgentAutomationRunEvent.safeParse(e.data).data?.automationRun.runId === runId,
        30000,
      );
      const turn = AgentAutomationRunEvent.parse(ev.data);
      const blocked = await cell.request("POST", "/connectors/call", {
        agentId,
        eventId: turn.eventId,
        connector: server.safeName,
        tool: "whoami",
        arguments: {},
      });
      expect(blocked).toMatchObject({ status: 409, body: { error: { code: "needs_reconnect" } } });
      const reply = await cell.request("POST", "/messages", {
        agentId,
        eventId: turn.eventId,
        conversationId: turn.conversation.id,
        threadRootMessageId: null,
        inReplyToMessageId: turn.message.id,
        idempotencyKey: `evt:${turn.eventId}:answer`,
        text: "I could not reach the records.",
      });
      expect(reply.status).toBeLessThan(300);
      expect(
        (await cell.request("POST", `/turns/${turn.eventId}/done`, { agentId, outcome: "replied" })).status,
      ).toBeLessThan(300);
      expected.unshift({ id: runId, status: "failed", reason: "connection_lost" });
      expect(await history()).toEqual(expected);
      expect(await status()).toBe(i === 2 ? "needs_attention" : "active");
    }
    expect((await api.post(`${base}/resume`)).status()).toBe(409);
    const rows = await ownerList();
    const pauses = rows.filter((n) => n.kind === "automation.paused");
    expect(pauses).toHaveLength(1);
    const pause = pauses[0];
    const failed = rows.find((n) => n.kind === "automation.run_failed");
    if (!pause || !failed) throw new Error("Missing failed or paused notice");
    expect(pause.recovery).toEqual({
      cause: "connection_lost",
      work,
      integration: name,
      target: { kind: "scheduled", agentId, automationId: id },
      action: { kind: "reconnect", serverId: server.id },
    });
    expect((await admin.get(`/api/v1/notices/${pause.id}/recovery`)).status()).toBe(404);
    await patchNotice(api, failed.id, {
      state: "snoozed",
      snoozedUntil: new Date(Date.now() + 3600000).toISOString(),
    });
    expect((await ownerList()).some((n) => n.id === failed.id)).toBe(false);
    // A historical row may hold a sensitive old title. Its reader and digest must use the new live projection.
    expect(
      (
        await asSuperuser("update app.notices set title=$2,body=$2,silent=true where id=$1 and user_id=$3", [
          pause.id,
          canary,
          userId,
        ])
      ).rowCount,
    ).toBe(1);
    const digest = await api.post("/api/v1/test/notices/digest-now");
    expect(digest.status()).toBe(200);
    const current = await ownerList();
    expect(current.some((n) => n.kind === "digest.daily")).toBe(true);
    expect(JSON.stringify(current)).not.toContain(canary);
    const bodies = finishedBodies(page, apiRequests());
    const selector = `[data-testid="notice-row"][data-id="${pause.id}"]`;
    const row = page.locator(selector);
    const button = row.getByRole("button", { name: `Reconnect ${name}`, exact: true });
    await page.goto(`${BASE_URL}/agent/notices`);
    await expect(row).toContainText("A connection expired. Reconnect it before resuming.");
    await expect(button).toBeVisible();
    await button.scrollIntoViewIfNeeded();
    await captureBackground(page, "recovery-action", selector);
    async function access(orgEnabled: boolean) {
      expect((await admin.patch(`/api/v1/mcp-servers/${server.id}`, { data: { orgEnabled } })).ok()).toBe(
        true,
      );
    }
    await access(false);
    await button.click();
    await expect(row).toContainText("An automated check needs attention.");
    await expect(row).not.toContainText(name);
    await expect(row).not.toContainText(work);
    await expect(page).toHaveURL(/\/agent\/notices/);
    await expect(button).toHaveCount(0);
    expect((await api.get(`/api/v1/notices/${pause.id}/recovery`)).status()).toBe(404);
    const hidden = (await ownerList()).find((n) => n.id === pause.id);
    expect(hidden).toMatchObject({ recovery: null, link: null, agentId: null, body: null });
    for (const restricted of [name, work, server.id, id, canary])
      expect(JSON.stringify(hidden)).not.toContain(restricted);
    await captureBackground(page, "recovery-redacted", selector);
    await access(true);
    await syntheticProvider({});
    await page.reload();
    await button.focus();
    await button.press("Enter");
    await expect(page).toHaveURL(`${BASE_URL}/settings/connections?connector=${server.id}`);
    await page.getByTestId(`connector-reconnect-${server.id}`).click();
    await connected();
    expect(await status()).toBe("needs_attention");
    expect(await history()).toEqual(expected);
    await page.goto(`${BASE_URL}/agent/notices`);
    await row.getByRole("button", { name: "Resume", exact: true }).click();
    // Scheduled consumes the edit parameter as soon as it has selected the live row.
    const editor = page.getByTestId("automation-editor");
    await expect(editor.getByTestId("automation-name-input")).toHaveValue(work);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agentId}/scheduled`);
    expect(await status()).toBe("needs_attention");
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await scheduledRow(page, id).getByTestId("scheduled-row-menu").click();
    await page.getByTestId("scheduled-menu-resume").click();
    await expect.poll(status).toBe("active");
    expect(await history()).toEqual(expected);
    expect((await bodies()).join("")).not.toContain(canary);
    await expect(page.locator("body")).not.toContainText(canary);
  } finally {
    await syntheticProvider({});
    await context.close();
    await cell.stop();
    await api.dispose();
    await admin.dispose();
  }
});
