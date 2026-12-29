import { expect, test } from "@playwright/test";
import { WorkSessionDraft } from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember } from "../support/actors";
import type { CardActionPayload } from "../support/fake-cell-plugin";
import { captureThemes, member, workspace } from "../support/files-activity";
import { askAgent, controlledCell, replyAndFinish } from "../support/files-turns";
import { workServer } from "../support/files-work";
import { newSessionChip, newSessionDialog, typeFirstPrompt } from "../support/new-session";
import { waitIdle } from "../support/work-zone-owners";

test("an owner approves a project, asks for its first session, handles an offline device and grants a team access", async ({
  browser,
}) => {
  test.setTimeout(240000);
  const space = await workspace(browser, "projects", "lead");
  const { admin, api, userId, bot, page } = space;
  const { device, name, sales, support, finance, tag } = await workServer(admin, api, userId, "lead");
  const cell = await controlledCell();
  const actor = member("projects-check-" + tag, "Mia Luna");
  await ensureMember(admin, actor, "standard");
  const mia = await apiAs(actor);
  const create = '[data-testid="agent-card"][data-kind="work_project"]';
  const update = '[data-testid="agent-card"][data-kind="work_project_update"]';
  const pending = ':has([data-state="pending"])';
  const dm = BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId;
  const propose = async (text: string, action: "create" | "update", input: object) => {
    const turn = await askAgent(cell, api, bot.dmId, text);
    const payload = { agentId: bot.id, eventId: turn.eventId };
    if (action === "create") {
      const targets = await cell.request<{ devices: { deviceId: string }[] }>(
        "POST",
        "/work-projects/targets",
        payload,
      );
      expect(targets.body.devices).toContainEqual(expect.objectContaining({ deviceId: device.deviceId }));
    }
    const result = await cell.request<{ approvalId: string }>("POST", "/work-projects/" + action, {
      ...payload,
      ...input,
    });
    expect(result.body, JSON.stringify(result.body)).toMatchObject({ approvalId: expect.any(String) });
    await replyAndFinish(cell, turn, "You can review it here.");
    const card = page.locator((action === "create" ? create : update) + pending);
    await expect(card).toBeVisible({ timeout: 20000 });
    return result.body.approvalId;
  };
  const decide = async (selector: string) => {
    const card = page.locator(selector + pending);
    const messageId = await card.evaluate((node) =>
      node.closest("[data-message-id]")?.getAttribute("data-message-id"),
    );
    expect(messageId).toBeTruthy();
    await card.getByTestId(selector === create ? "work-project-create" : "work-project-update-apply").click();
    const decided = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === `/api/v1/cards/${messageId}/decision`,
      { timeout: 45000 },
    );
    await page.getByTestId("agent-card-confirm-submit").click();
    expect((await decided).status()).toBe(200);
    await expect(page.getByTestId("agent-card-confirm")).toBeHidden();

    // The decision wakes the same agent in a new turn, even if the device cannot apply the change.
    // This manual cell must complete it before the next message can leave the owner's queue.
    const event = await cell.waitFor((entry) => {
      if (entry.type !== "agent.card_action.v1") return false;
      const action = entry.data as unknown as CardActionPayload;
      return (
        action.agent.id === bot.id &&
        action.conversation.id === bot.dmId &&
        action.cardAction.messageId === messageId
      );
    }, 20000);
    const action = event.data as unknown as CardActionPayload;
    expect(action.cardAction).toMatchObject({
      kind: selector === create ? "work_project" : "work_project_update",
      outcome: "approved",
    });
    expect(action.cardAction).not.toHaveProperty("grant");
    await replyAndFinish(cell, action, "I received your project decision.");
  };
  try {
    await cell.ackAll();
    await page.goto(dm);
    const input = { deviceId: device.deviceId, teamUnitId: sales.id };
    const firstPrompt = "Check the invoice dates and list upcoming renewals.";
    const id = await propose("Start a project for our Sales and Support invoices.", "create", {
      ...input,
      name: "Atlas Invoices",
      firstPrompt,
      extraTeamUnitIds: [support.id],
    });
    const detail = await api.get("/api/v1/approvals/" + id);
    expect(detail.ok()).toBe(true);
    const { actionHash } = await detail.json();
    const url = "/api/v1/approvals/" + id + "/decision";
    const data = { actionHash, outcome: "approved" };
    expect([403, 404]).toContain((await mia.post(url, { data })).status());
    const first = page.locator(create).first();
    const body = first.getByTestId("work-project-card");
    await expect(body).toContainText(name + " · Company server");
    await expect(body).toContainText("Everyone in Sales, Support");
    await expect(body).toContainText(firstPrompt);
    await captureThemes(page, "project-card-pending", create);
    await decide(create);
    await expect(body).toHaveAttribute("data-state", "created", { timeout: 45000 });
    expect((await api.post(url, { data })).status()).toBe(409);
    const project = await body.getByRole("link", { name: "Open project" }).getAttribute("href");
    expect(project).toMatch(/^\/work-zone\/projects\//);
    const projectUnitId = project?.split("/").at(-1);
    if (!projectUnitId) throw new Error("Missing project");
    // The server is the admin's: the project exists, but its first session waits for that owner's yes. The card says so,
    // and Start session is what asks.
    await expect(body.getByRole("link", { name: "Open session" })).toHaveCount(0);
    await expect(body).toContainText(
      `The first session didn’t start: the owner of ${name} has to allow it. Press Start session to ask them.`,
    );
    await captureThemes(page, "project-card-created", create);
    await body.getByTestId("work-project-start").click();
    const dialog = newSessionDialog(page);
    await expect(newSessionChip(page, "folder")).toContainText("Atlas Invoices", { timeout: 15000 });
    await typeFirstPrompt(page, firstPrompt);
    const launch = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/work-sessions",
    );
    const start = dialog.getByTestId("start-session");
    await expect(start).toBeEnabled({ timeout: 15000 });
    await start.click();
    const asked = await launch;
    expect(asked.status()).toBe(202);
    const { requestId, sessionId, revision } = WorkSessionDraft.parse(await asked.json());
    await expect(dialog.getByTestId("launch-request")).toContainText("Waiting for the device owner");
    const accepted = await admin.post(`/api/v1/work-admissions/${requestId}/decision`, {
      data: { decision: "accept", expectedRevision: revision },
    });
    expect(accepted.status()).toBe(200);
    await expect(page).toHaveURL(`${BASE_URL}/work-zone/${sessionId}`, { timeout: 15000 });
    expect((await api.get("/api/v1/work-sessions/" + sessionId)).ok()).toBe(true);
    expect([403, 404]).toContain((await mia.get("/api/v1/work-sessions/" + sessionId)).status());
    const view = page.getByTestId("session-view");
    await expect(view).toHaveAttribute("data-status", /^(idle|waiting_approval)$/, { timeout: 30000 });
    if ((await view.getAttribute("data-status")) === "waiting_approval") {
      await page.getByTestId("approval-banner").getByTestId("approve-once").click();
    }
    await waitIdle(api, sessionId, 45000);
    await page.goto(dm);
    await propose("Create a project for refunds too.", "create", { ...input, name: "April refunds" });
    await device.shutdown();
    await expect
      .poll(
        async () => {
          const { devices } = await (await admin.get("/api/v1/devices")).json();
          return devices.find((d: { id: string }) => d.id === device.deviceId)?.status;
        },
        { timeout: 20000 },
      )
      .toBe("offline");
    await decide(create);
    const failed = page.locator(create + ':has([data-state="failed"])');
    await expect(failed).toContainText("The device is offline. Ask again when it’s back.");
    await propose("Share Atlas Invoices with Finance.", "update", {
      action: "assign_team",
      projectUnitId,
      teamUnitId: finance.id,
    });
    const change = page.locator(update);
    await expect(change).toContainText("Everyone in Finance");
    await change.scrollIntoViewIfNeeded();
    await captureThemes(page, "project-card-failed", create + ':has([data-state="failed"]), ' + update);
    await decide(update);
    await expect(change).toContainText("Access given by you.");
    await change.getByRole("link", { name: "Open project" }).click();
    await expect(page).toHaveURL(BASE_URL + project);
    await page.getByTestId("project-tab-settings").click();
    for (const team of [support, finance]) {
      const row = page.getByTestId("project-team-row-" + team.id);
      await expect(row).toBeVisible();
      await expect(row).toContainText(team.name);
    }
  } finally {
    await device.stop();
    await cell.stop();
    await mia.dispose();
    await space.close();
  }
});
