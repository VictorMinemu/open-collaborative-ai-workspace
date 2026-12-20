import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Agent, OpenDmResponse } from "../../packages/contracts/src/agent";
import { AgentMentionEvent, AgentTaskEvent } from "../../packages/contracts/src/agent-channel";
import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import {
  AgentChannelSubagentLaunchResponse,
  AgentChannelSubagentListResponse,
  AgentChannelSubagentSendResponse,
  MissionView,
} from "../../packages/contracts/src/background-tasks";
import { McpServer } from "../../packages/contracts/src/mcp";
import { BackgroundConnectorStats } from "../../packages/contracts/src/testing-background-proof";
import { apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { startCell } from "../support/agent-section";
import { setApprovalPolicy } from "../support/approvals";
import { inboxItem } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import { BackgroundCell } from "../support/background-cell";
import { acceptance, controlMission, missionPlan } from "../support/background-mission";
import { captureBackground, parsed } from "../support/background-work";
import { FAKE_MCP_HOST, FAKE_URL } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] } });

test("the task owns five named helpers, two individual approvals, scoped instructions and independent Stop", async ({
  browser,
}, info) => {
  test.setTimeout(260000);
  const admin = await apiAs(ADMIN);
  const person = {
    name: "Devon Parker",
    email: `helper-${info.project.name}@ocw.test`,
    password: randomUUID(),
  };
  await ensureMember(admin, person, "admin");
  const api = await apiAs(person);
  const { page, context } = await openAs(browser, person, info.project.name);
  const requestName = `Supplier notes ${info.project.name}`;
  const issuer = `http://${FAKE_MCP_HOST}/mcp-oauth`;
  const server = await parsed(
    await api.post("/api/v1/mcp-servers", {
      data: {
        name: requestName,
        transport: "streamable-http",
        url: `${issuer}/mcp`,
        authMode: "per_member_oauth",
        oauthClient: { issuer, clientId: "ocw-e2e" },
      },
    }),
    McpServer,
  );
  const logical = `${server.safeName}__create_record`;
  const stats = async () =>
    BackgroundConnectorStats.parse(await (await fetch(`${FAKE_URL}/mcp-oauth/__stats`)).json()).mcpCalls;
  const writes = new Map<string, number>();
  const instructions = new Map<string, string[]>();
  const admissions = new Map<string, string>();
  const nested: number[] = [];
  const main = Promise.withResolvers<void>();
  const handoff = "Check the packing list too.";
  const waiting = "Hold the supplier dates for review";
  const hold = Promise.withResolvers<void>();
  const background = new BackgroundCell(async (input, call, signal) => {
    const { assignment, laneId, mailbox, pin } = input;
    admissions.set(assignment, laneId);
    instructions.set(assignment, [...(instructions.get(assignment) ?? []), ...mailbox]);
    if (assignment === "Check the supplier details" && !mailbox.length) {
      const attempt = await call("/subagents/launch", {
        requestId: randomUUID(),
        name: "Nested",
        assignment: "Delegate the remaining checks",
      });
      nested.push(attempt.status);
      await main.promise;
    }
    if (assignment === waiting) {
      await Promise.race([
        hold.promise,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    }
    if (!assignment.startsWith("Create ")) return "result";
    const action = { connector: server.safeName, tool: "create_record", arguments: { title: assignment } };
    if (!pin) {
      const ask = await call("/connectors/call", action);
      if (ask.status !== 409 || JSON.stringify(ask.body).includes("approval_required") === false)
        throw new Error("Missing host approval");
      return "approval";
    }
    if (pin.tool !== logical || pin.arguments !== JSON.stringify(action.arguments))
      throw new Error("Changed approval action");
    const result = await call("/connectors/call", action);
    if (result.status !== 200) throw new Error("Approved action was not dispatched");
    writes.set(laneId, (writes.get(laneId) ?? 0) + 1);
    return "result";
  });
  const cell = await startCell({ autoReply: false, autoDone: false, background });
  try {
    await page.goto(`${BASE_URL}/settings/connections`);
    await page.getByTestId(`connector-connect-${server.id}`).click();
    await expect(page.getByTestId("connections-toast-text")).toHaveText(
      `${requestName} connected. Ask your bot again.`,
      { timeout: 25000 },
    );
    expect((await api.post(`/api/v1/connectors/${server.id}/probe`)).ok()).toBe(true);
    const bot = await parsed(
      await api.post("/api/v1/agents", {
        data: {
          name: "Supplier assistant",
          username: `records${randomUUID().slice(0, 7)}`,
          instructions: "Help the team check its suppliers.",
          modelProvider: "mock",
          modelId: "mock-1",
        },
      }),
      Agent,
    );
    const agentId = bot.id;
    await waitBotReady(api, agentId);
    expect(
      (
        await api.patch(`/api/v1/agents/${agentId}/capabilities`, {
          data: { tools: [{ sourceKind: "mcp", sourceId: server.id, tool: logical }] },
        })
      ).ok(),
    ).toBe(true);
    await setApprovalPolicy(api, {
      scopeUnitId: null,
      toolPattern: logical,
      mode: "always",
      approverKind: "requester",
    });
    const { dmId } = await parsed(await api.post(`/api/v1/agents/${agentId}/dm`), OpenDmResponse);
    const chat = `${BASE_URL}/chat/dm/${dmId}`;
    const note = await postAs(api, dmId, "The packing list confirms the supplier and its shipment.");
    const mention = await cell.waitFor(
      (e) =>
        e.type === "agent.mention.v1" && AgentMentionEvent.safeParse(e.data).data?.message.id === note.id,
      25000,
    );
    const { eventId } = AgentMentionEvent.parse(mention.data);
    expect(
      (await cell.request("POST", `/turns/${eventId}/done`, { agentId, outcome: "replied" })).status,
    ).toBeLessThan(300);
    const reference = { kind: "message", id: note.id, version: "1" };
    const run = async () => {
      const draft = await parsed(
        await api.post(`/api/v1/background/${agentId}/missions`, {
          data: { requestId: randomUUID(), conversationId: dmId, rootMessageId: null, plan: missionPlan() },
        }),
        MissionView,
      );
      const mission = await parsed(
        await api.post(`/api/v1/missions/${draft.id}/decisions`, { data: acceptance(draft) }),
        MissionView,
      );
      const controller = await controlMission(api, cell, mission);
      const { origin, turn } = controller;
      expect(turn.turn?.tools).toContain("ocw_subagent_launch");
      const create = async (name: string, assignment: string) =>
        AgentChannelSubagentLaunchResponse.parse(
          (
            await cell.request("POST", "/subagents/launch", {
              ...origin,
              requestId: randomUUID(),
              name,
              assignment,
              references: [reference],
            })
          ).body,
        );
      const launch = async (name: string, assignment: string) => {
        const result = await create(name, assignment);
        if (!result.ok) throw new Error(`Launch refused (${result.code})`);
        return result.helperId;
      };
      const send = async (helperId: string) =>
        AgentChannelSubagentSendResponse.parse(
          (
            await cell.request("POST", "/subagents/send", {
              ...origin,
              requestId: randomUUID(),
              helperId,
              text: handoff,
            })
          ).body,
        );
      const done = async () =>
        expect(
          (await cell.request("POST", `/turns/${origin.eventId}/done`, { agentId, outcome: "replied" }))
            .status,
        ).toBeLessThan(300);
      const helper = async (id: string) => (await controller.task()).helpers.find((h) => h.id === id);
      const decision = async (id: string) => {
        await expect.poll(async () => (await helper(id))?.status, { timeout: 30000 }).toBe("approval");
        const approval = (await helper(id))?.approvalId;
        if (!approval) throw new Error("No live approval");
        return approval;
      };
      return { ...controller, mission, create, launch, send, done, helper, decision };
    };
    const p = await run();
    const left = await p.launch("Dates", waiting);
    const right = await p.launch("Shipping", "Check the supplier details");
    await expect
      .poll(async () => (await p.task()).helpers.map((h) => h.status), { timeout: 35000 })
      .toEqual(["running", "running"]);
    expect(await p.send(right)).toMatchObject({ ok: true, helperId: right });
    await page.goto(chat);
    const root = '[data-testid="agent-card"][data-kind="task"]';
    const section = page.getByRole("region", { name: "Helpers", exact: true }).last();
    await expect(section).toContainText("2 of 5");
    await section.scrollIntoViewIfNeeded();
    await captureBackground(page, "helpers-parallel", root);
    const stopDates = section.getByRole("button", { name: "Stop Dates", exact: true });
    await stopDates.focus();
    await stopDates.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Stop Dates?" });
    const submit = dialog.getByRole("button", { name: "Stop Dates", exact: true });
    await dialog.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Tab");
    await expect(submit).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(stopDates).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(stopDates).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(stopDates).toBeFocused();
    expect((await p.helper(left))?.status).toBe("running");
    await stopDates.press("Enter");
    await submit.click();
    await expect.poll(async () => (await p.helper(left))?.status).toBe("stopped");
    expect((await p.helper(right))?.status).toBe("running");
    await expect(section.getByRole("heading", { name: "Helpers", exact: true })).toBeFocused();
    expect(admissions.get(waiting)).toBe(left);
    await expect.poll(() => nested.length).toBe(1);
    expect(nested[0]).toBeGreaterThanOrEqual(400);
    main.resolve();
    await expect.poll(async () => (await p.helper(right))?.status, { timeout: 30000 }).toBe("complete");
    expect(instructions.get("Check the supplier details")).toEqual([handoff]);
    expect(instructions.get(waiting)).toEqual([]);
    const count = await stats();
    const writer = await p.launch("Recorder", "Create receipt entry");
    const writerId = await p.decision(writer);
    const second = await p.launch("Reviewer", "Create inspection entry");
    const secondId = await p.decision(second);
    await p.launch("Checklist", "Verify the packing list");
    expect(await p.create("Extra", "Check more dates")).toMatchObject({ ok: false, code: "limit" });
    await p.done();
    expect(await stats()).toBe(count);
    const detail = async (id: string) => parsed(await api.get(`/api/v1/approvals/${id}`), ApprovalDetail);
    for (const [lane, id, name] of [
      [writer, writerId, "Recorder"],
      [second, secondId, "Reviewer"],
    ] as const) {
      const d = await detail(id);
      expect(d).toMatchObject({ status: "pending", subagent: { id: lane, name }, requestedBy: { agentId } });
      expect(d.reusableScopes ?? []).toEqual([]);
      await expect(
        section
          .getByRole("listitem")
          .filter({ hasText: name })
          .getByRole("link", { name: "Review approval" }),
      ).toHaveAttribute("href", `/approvals/${id}`);
    }
    // The final checklist result replaces the card. Wait for the authorized
    // projection of all five slots before centering the pending decisions.
    await expect(section.getByText("Completed", { exact: true })).toHaveCount(2, { timeout: 30000 });
    const links = section.getByRole("link", { name: "Review approval", exact: true });
    await expect(links).toHaveCount(2);
    await links.first().evaluate((link) => link.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(links.first()).toBeInViewport();
    await expect(links.last()).toBeInViewport();
    await captureBackground(page, "helper-approval", root);
    const approve = async (id: string, lane: string, fromParent: boolean) => {
      const d = await detail(id);
      const action = fromParent
        ? page.locator('[data-testid="agent-card"][data-kind="approval"]').filter({ hasText: "Recorder" })
        : inboxItem(page, id);
      await expect(action).toContainText(fromParent ? "Recorder" : "Reviewer");
      await action.getByTestId(fromParent ? "agent-card-approve" : "approval-item-approve").click();
      const request = page.waitForRequest(
        (r) => r.method() === "POST" && (r.url().includes("/decision") || r.url().includes("/actions")),
      );
      await page
        .getByTestId(fromParent ? "agent-card-confirm-submit" : "approval-item-confirm-submit")
        .click();
      const sent = await request;
      expect(JSON.stringify(sent.postDataJSON())).toContain(d.actionHash);
      await expect.poll(async () => (await detail(id)).status, { timeout: 30000 }).toBe("applied");
      await expect.poll(async () => (await p.helper(lane))?.status, { timeout: 30000 }).toBe("complete");
      expect(writes.get(lane)).toBe(1);
      expect(
        (
          await api.post(`/api/v1/approvals/${id}/decision`, {
            data: { outcome: "approved", actionHash: d.actionHash, scope: "once" },
          })
        ).status(),
      ).toBe(409);
    };
    await approve(writerId, writer, true);
    await page.goto(`${BASE_URL}/agent/approvals`);
    await approve(secondId, second, false);
    expect(await stats()).toBe(count + 2);
    const ready = await cell.waitFor(
      (e) =>
        e.type === "agent.task.v1" &&
        AgentTaskEvent.safeParse(e.data).data?.task.helpersReady === true &&
        AgentTaskEvent.parse(e.data).task.taskId === p.taskId,
      45000,
    );
    const parent = AgentTaskEvent.parse(ready.data);
    const list = AgentChannelSubagentListResponse.parse(
      (await cell.request("POST", "/subagents/list", { agentId, eventId: parent.eventId })).body,
    );
    if (!list.ok) throw new Error(`Synthesis refused (${list.code})`);
    expect(list.items.map((h) => h.status)).toEqual([
      "stopped",
      "complete",
      "complete",
      "complete",
      "complete",
    ]);
    for (const sibling of list.items.slice(1)) expect(sibling.claims[0]?.references).toEqual([reference]);
    await page.goto(chat);
    await expect(section.getByText("Checked the supplied reference.", { exact: true })).toHaveCount(4);
    await expect(links).toHaveCount(0);
    await section.scrollIntoViewIfNeeded();
    await captureBackground(page, "helper-result", root);
    expect(
      (
        await cell.request("POST", "/tasks/finish", {
          eventId: parent.eventId,
          agentId,
          outcome: "blocked",
          summary: "One check stopped before completion.",
        })
      ).body,
    ).toMatchObject({ ok: true });
    await cell.request("POST", `/turns/${parent.eventId}/done`, { agentId, outcome: "replied" });
    const q = await run();
    const pending = await q.launch("Assessor", "Create pending entry");
    const pendingId = await q.decision(pending);
    const slow = await q.launch("Dates", waiting);
    await expect.poll(async () => (await q.helper(slow))?.status, { timeout: 30000 }).toBe("running");
    expect(await q.send(slow)).toMatchObject({ ok: true });
    await q.done();
    const stop = page.locator(root).last().getByTestId("task-stop");
    await stop.click();
    await expect.poll(async () => (await q.task()).mission?.taskStatus).toBe("stopped");
    const final = await q.task();
    expect(final.helpers.every((h) => h.status === "stopped" && !h.canStop && !h.approvalId)).toBe(true);
    await expect(section).toContainText("Assessor");
    await expect(section).toContainText("This task has stopped.");
    await expect(section.getByText("Stopped", { exact: true })).toHaveCount(2);
    await expect(links).toHaveCount(0);
    await expect(section.getByRole("button")).toHaveCount(0);
    await section.scrollIntoViewIfNeeded();
    await captureBackground(page, "helpers-stopped", root);
    expect((await detail(pendingId)).status).not.toBe("pending");
    expect(
      (
        await asSuperuser(
          "select id from app.task_helpers where task_id=$1 and (mailbox<>'[]'::jsonb or approval_id is not null)",
          [q.taskId],
        )
      ).rowCount,
    ).toBe(0);
    expect(await stats()).toBe(count + 2);
    expect(background.history.some((e) => e.stage === "stopped" && e.laneId === slow)).toBe(true);
    expect(
      (
        await asSuperuser("select id from app.messages where conversation_id=$1 and body like $2", [
          dmId,
          "%Checked the supplied reference.%",
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await asSuperuser(
          "select c.message_id from app.message_cards c join app.messages m on m.id=c.message_id where m.conversation_id=$1 and c.kind='approval'",
          [dmId],
        )
      ).rowCount,
    ).toBe(3);
  } finally {
    hold.resolve();
    main.resolve();
    await context.close();
    await cell.stop();
    await api.dispose();
    await admin.dispose();
  }
});
