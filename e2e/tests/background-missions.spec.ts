import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Agent, AgentList } from "../../packages/contracts/src/agent";
import { MissionView } from "../../packages/contracts/src/background-tasks";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs } from "../support/actors";
import { startCell } from "../support/agent-section";
import { addBot, waitBotReady } from "../support/automations";
import { acceptance, controlMission, missionPlan, proposeMission } from "../support/background-mission";
import { captureBackground, parsed } from "../support/background-work";
import { postAs } from "../support/chat";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

test("a team mission needs one fresh decision and live evidence, and losing thread access clears shared progress", async ({
  browser,
}, info) => {
  test.setTimeout(185000);
  const admin = await apiAs(ADMIN);
  const makePerson = (name: string) => ({
    name,
    email: `mission-${name.toLowerCase()}-${info.project.name}@ocw.test`,
    password: randomUUID(),
  });
  const pat = makePerson("Pat"),
    taylor = makePerson("Taylor");
  const userId = await ensureMember(admin, pat, "developer"),
    otherId = await ensureMember(admin, taylor, "standard");
  const api = await apiAs(pat),
    peer = await apiAs(taylor);
  const cell = await startCell({ autoReply: false, autoDone: false });
  const requester = await openAs(browser, pat, info.project.name),
    viewer = await openAs(browser, taylor, info.project.name);
  const page = requester.page,
    other = viewer.page;
  const root = '[data-testid="agent-page"] article';
  try {
    const mine = await parsed(await api.get("/api/v1/agents"), AgentList);
    expect(mine.agents.some((a) => a.scope === "personal" && a.ownerUserId === userId)).toBe(false);
    const bot = await parsed(
      await admin.post("/api/v1/agents", {
        data: {
          name: "Shipment review",
          username: `verifier${randomUUID().slice(0, 6)}`,
          instructions: "Verify the supplied records.",
          modelProvider: "mock",
          modelId: "mock-1",
        },
      }),
      Agent,
    );
    const room = await createChannel(admin, `verification-${randomUUID().slice(0, 7)}`, "private");
    await addBot(admin, room, bot.id);
    await waitBotReady(admin, bot.id);
    for (const id of [userId, otherId])
      expect(
        (await admin.post(`/api/v1/channels/${room}/members`, { data: { kind: "user", id } })).ok(),
      ).toBe(true);
    const mission = await proposeMission(api, cell, bot, room, missionPlan());
    const thread = `${BASE_URL}/chat/${room}?thread=${mission.rootMessageId}`;
    const direct = BASE_URL + mission.link;
    for (const surface of [page, other]) {
      await surface.goto(thread);
      const link = surface
        .getByTestId("thread-panel")
        .getByRole("link", { name: "Review mission", exact: true });
      await expect(link).toHaveCount(1);
      await expect(link).toHaveAttribute("href", mission.link);
      await surface.goto(direct);
    }
    const article = page.locator(root);
    const accept = article.getByRole("button", { name: "Accept mission", exact: true });
    await expect(accept).toBeVisible();
    await expect(other.getByText("This item is unavailable.", { exact: true })).toBeVisible();
    await expect(other.getByRole("button", { name: "Accept mission" })).toHaveCount(0);
    expect((await peer.post(`${mission.path}/decisions`, { data: acceptance(mission.draft) })).status()).toBe(
      404,
    );
    const editButton = article.getByRole("button", { name: "Edit plan", exact: true });
    const edit = page.getByRole("dialog", { name: "Edit plan" });
    await editButton.focus();
    await editButton.press("Enter");
    await expect(edit).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editButton).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(editButton).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(editButton).toBeFocused();
    await editButton.press("Enter");
    await edit.getByLabel("Objective").fill("Verify delivery of the revised supplier request");
    await edit.getByRole("button", { name: "Review plan" }).click();
    const revisedHeading = article.getByRole("heading", {
      name: "Verify delivery of the revised supplier request",
      exact: true,
    });
    await expect(revisedHeading).toBeFocused();
    const revised = await mission.read();
    expect(revised.revision).toBe(2);
    expect(revised.taskId).toBeNull();
    expect((await api.post(`${mission.path}/decisions`, { data: acceptance(mission.draft) })).status()).toBe(
      409,
    );
    await captureBackground(page, "mission-draft", root);
    await accept.focus();
    await accept.press("Enter");
    await expect(article).toContainText("0 of 3 criteria met");
    await expect(revisedHeading).toBeFocused();
    const accepted = await mission.read();
    expect(accepted.status).toBe("accepted");
    const first = await controlMission(api, cell, accepted);
    // Repeating the exact agreement returns the original admission. The
    // superseded proposal must still be refused after that first admission.
    const duplicate = await api.post(`${mission.path}/decisions`, { data: acceptance(revised) });
    expect(duplicate.status()).toBe(200);
    expect(MissionView.parse(await duplicate.json())).toMatchObject({
      status: "accepted",
      taskId: accepted.taskId,
      taskMessageId: accepted.taskMessageId,
      remainingTurns: accepted.remainingTurns,
      version: accepted.version,
    });
    expect((await api.post(`${mission.path}/decisions`, { data: acceptance(mission.draft) })).status()).toBe(
      409,
    );
    expect((await mission.read()).taskId).toBe(accepted.taskId);
    expect(await first.finish()).toMatchObject({ ok: false, code: "mission_incomplete" });
    const elsewhere = await createChannel(admin, `restricted-${randomUUID().slice(0, 6)}`, "private");
    const hidden = await postAs(admin, elsewhere, "Restricted record");
    expect(await first.mark(0, hidden.id)).toMatchObject({ ok: false, code: "invalid_evidence" });
    expect(await first.mark(0, mission.rootMessageId)).toMatchObject({ ok: true, met: 1 });
    // The card update invalidates the old view. Verify live progress before
    // exercising the separate manual refresh and reviewing the new article.
    await expect(article).toContainText("1 of 3 criteria met");
    const [refreshed] = await Promise.all([
      page.waitForResponse((r) => r.url() === API_URL + mission.path && r.request().method() === "GET"),
      page.getByRole("button", { name: "Refresh mission" }).click(),
    ]);
    expect(refreshed.status()).toBe(200);
    await expect(article).toContainText("1 of 3 criteria met");
    await expect(article.getByRole("progressbar", { name: "Mission progress" })).toHaveAttribute(
      "value",
      "1",
    );
    await captureBackground(page, "mission-progress", root);
    await other.goto(thread);
    const card = other
      .getByTestId("thread-panel")
      .getByTestId("agent-card")
      .filter({ hasText: "1 of 3 criteria met" });
    await expect(card).toBeVisible({ timeout: 25000 });
    await card.getByText("View mission", { exact: true }).click();
    await expect(card).toContainText("Confirm the recipient");
    await expect(card.getByTestId("task-stop")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Accept mission" })).toHaveCount(0);
    expect((await first.task(peer)).mission).toMatchObject({
      requester: false,
      canDecide: false,
      agentName: "Agent",
      criteria: [{ outcome: "met" }, { outcome: "pending" }, { outcome: "pending" }],
    });
    const editSource = await api.patch(`/api/v1/messages/${mission.rootMessageId}`, {
      data: { body: "Corrected signed supplier record. Review the quantity again." },
    });
    expect(editSource.ok()).toBe(true);
    await expect(article).toContainText("Evidence changed");
    expect(await first.finish()).toMatchObject({ ok: false, code: "mission_incomplete" });
    const [version] = (
      await asSuperuser<{ v: string }>(
        "select 'edit.'||(extract(epoch from edited_at)*1000000)::bigint::text as v from app.messages where id=$1",
        [mission.rootMessageId],
      )
    ).rows;
    if (!version) throw new Error("Missing signed record revision");
    for (let n = 0; n < 3; n++)
      expect(await first.mark(n, mission.rootMessageId, version.v)).toMatchObject({ ok: true, met: n + 1 });
    expect(await first.finish()).toEqual({ ok: true, status: "done" });
    await page.reload();
    await expect(article).toContainText("Mission complete");
    await expect(article).toContainText("3 of 3 criteria met");
    await captureBackground(page, "mission-complete", root);
    const finalCard = other
      .getByTestId("thread-panel")
      .getByTestId("agent-card")
      .filter({ hasText: "3 of 3 criteria met" });
    await expect(finalCard).toBeVisible();
    expect((await admin.delete(`/api/v1/channels/${room}/members/user/${otherId}`)).ok()).toBe(true);
    await expect(finalCard).toHaveCount(0);
    await expect(other.getByText("Confirm the recipient", { exact: true })).toHaveCount(0);
    expect((await peer.get(`${first.path}/background`)).status()).toBe(404);
    await other.goto(direct);
    await expect(other.getByText("This item is unavailable.", { exact: true })).toBeVisible();
    await expect(other.locator("body")).not.toContainText("Confirm the recipient");

    const second = await proposeMission(api, cell, bot, room, missionPlan(5));
    const started = await parsed(
      await api.post(`${second.path}/decisions`, { data: acceptance(second.draft) }),
      MissionView,
    );
    const partial = await controlMission(api, cell, started);
    expect(await partial.mark(0, second.rootMessageId)).toMatchObject({ ok: true, met: 1 });
    await page.goto(BASE_URL + second.link);
    await expect(article).toContainText("1 of 5 criteria met");
    await article.getByTestId("task-stop").click();
    await expect(article.getByText("Stopped", { exact: true })).toBeVisible();
    await expect(article).toContainText("Unresolved");
    await expect(article).not.toContainText("Mission complete");
    await captureBackground(page, "mission-partial", root);
    await page.reload();
    await expect(article).toContainText("1 of 5 criteria met");
    expect((await partial.task()).mission?.taskStatus).toBe("stopped");
  } finally {
    await viewer.context.close();
    await requester.context.close();
    await cell.stop();
    await peer.dispose();
    await api.dispose();
    await admin.dispose();
  }
});
