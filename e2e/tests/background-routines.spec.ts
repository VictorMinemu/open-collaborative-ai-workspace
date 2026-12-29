import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  AgentAutomationRunEvent,
  AgentChannelAutomationPropose,
  AgentChannelAutomationProposeResponse,
  AgentMentionEvent,
} from "../../packages/contracts/src/agent-channel";
import { RunAutomationResponse } from "../../packages/contracts/src/automations";
import {
  ROUTINE_TEMPLATES,
  RoutineEnrollment,
  RoutineList,
  RoutineView,
} from "../../packages/contracts/src/background";
import { BotPolicyView } from "../../packages/contracts/src/bot-capabilities";
import { apiAs, BASE_URL, openAs, SAM } from "../support/actors";
import { freshNamedAgent, samApi, startCell } from "../support/agent-section";
import { captureBackground, parsed } from "../support/background-work";
import { openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { expireInterview } from "../support/interview-seed";
import { answerInterview } from "../support/onboarding";
import { openScheduled } from "../support/scheduled";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

test("an interview can end with no routines and each reviewed template keeps its own decision", async ({
  browser,
}, info) => {
  test.setTimeout(155000);
  const { sam, samId } = await samApi(),
    admin = await apiAs(ADMIN);
  const bot = await freshNamedAgent(sam, samId, "Mara", "rose", { interview: "running" });
  const base = `/api/v1/background/${bot.id}/routines`;
  const list = async () => parsed(await sam.get(base), RoutineList);
  const saved = async () => (await list()).items.filter((i) => i.automation);
  const sections = {
    whoYouAre: "I help the design team.",
    whatYouDo: "Review upcoming deadlines.",
    toolsYouUse: "The team calendar.",
    howToTalkToYou: "Short and direct.",
    onMyOwn: "Prepare a draft for review.",
    alwaysAskFirst: "Sharing a draft.",
    goals: "Make the next review easy to prepare.",
  };
  let cell = await startCell({
    onboardingAnswer: answerInterview([{ calls: [] }, { propose: { sections } }]),
    replyText: () => "Which work would you like to discuss?",
  });
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const invite = page.getByTestId("interview-strip");
    await expect(invite).toBeVisible({ timeout: 20000 });
    await expect(
      page.getByText("Which work would you like to discuss?", { exact: false }).last(),
    ).toBeVisible({ timeout: 30000 });
    const optional = page.locator("details").filter({ hasText: "Optional routines" });
    await optional.locator("summary").press("Enter");
    for (const item of ROUTINE_TEMPLATES)
      await expect(optional.getByRole("button", { name: `Review ${item.name}` })).toBeVisible();
    await captureBackground(page, "routines-interview", "details[open]");
    expect(await saved()).toHaveLength(0);
    await expireInterview(sam, bot.id);
    await expect(invite).toHaveCount(0);
    await postAs(sam, bot.dmId, "/profile");
    await expect(invite).toBeVisible({ timeout: 20000 });
    const profile = page.getByTestId("profile-card").last();
    await profile.getByTestId("profile-card-save").click({ timeout: 25000 });
    await expect(profile.getByTestId("profile-card-decided")).toContainText("Saved by you");
    await expect(invite).toHaveCount(0);
    expect(await saved()).toHaveLength(0);
    expect((await admin.get(base)).status()).toBe(404);
    await openScheduled(page, bot.id);
    const panel = page.getByRole("region", { name: "Routines", exact: true });
    const morning = panel.getByRole("listitem").filter({ hasText: "Morning briefing" });
    const open = morning.getByRole("button", { name: "Review Morning briefing" });
    await open.focus();
    await open.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Morning briefing" });
    await expect(dialog.getByLabel("Instructions")).toHaveValue(ROUTINE_TEMPLATES[0].instructions);
    await dialog.getByRole("combobox", { name: "Sources", exact: true }).selectOption("memory");
    await expect(dialog.getByRole("button", { name: "Create routine" })).toBeEnabled();
    await captureBackground(page, "routine-review", '[role="dialog"]');
    const creating = page.waitForResponse(
      (r) => r.url().endsWith(`${base}/morning`) && r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "Create routine" }).click();
    const response = await creating;
    expect(response.status()).toBe(201);
    const sent = RoutineEnrollment.parse(response.request().postDataJSON());
    const created = RoutineView.parse(await response.json());
    const again = await parsed(await sam.post(`${base}/morning`, { data: sent }), RoutineView);
    expect(again).toEqual(created);
    expect(created.automation?.target.kind).toBe("dm");
    await expect(morning.getByRole("button", { name: "Pause" })).toBeVisible();
    await expect(morning).toContainText("Memory only");
    // Creating the schedule replaces the review button. Focus must remain on this routine.
    await expect(morning.getByRole("heading", { name: "Morning briefing", exact: true })).toBeFocused();
    await panel.scrollIntoViewIfNeeded();
    await captureBackground(page, "routine-saved", 'section[aria-label="Routines"]');
    await morning.getByRole("button", { name: "Pause" }).click();
    await expect(morning.getByRole("button", { name: "Resume" })).toBeVisible();
    expect((await saved()).map((i) => i.automation?.status)).toEqual(["paused"]);
    // Another option may be inspected without saving or resuming the first.
    const second = panel.getByRole("button", { name: "Review Monday check-in" });
    await second.click();
    const monday = page.getByRole("dialog", { name: "Monday check-in" });
    await monday.getByRole("button", { name: "Cancel" }).click();
    await expect(second).toBeFocused();
    expect(await saved()).toHaveLength(1);
    const programmed = await parsed(
      await sam.post(`${base}/monday`, {
        data: {
          requestId: randomUUID(),
          instructions: ROUTINE_TEMPLATES[1].instructions,
          cron: "30 9 * * 1",
          timeZone: "UTC",
          model: null,
          sourceScope: "workspace",
          notifyDone: true,
          delivery: "same",
        },
      }),
      RoutineView,
    );
    expect(programmed.automation?.dmDelivery).toBe("same");

    // The bot obtains a signed-in person's event and uses the same platform
    // approval route as an automation proposal made during onboarding.
    await cell.stop();
    cell = await startCell({ autoReply: false });
    const message = await postAs(sam, bot.dmId, "Suggest a weekly review of my repetitive work.");
    const e = await cell.waitFor(
      (ev) =>
        ev.type === "agent.mention.v1" &&
        AgentMentionEvent.safeParse(ev.data).data?.message.id === message.id,
      25000,
    );
    const mention = AgentMentionEvent.parse(e.data);
    expect(mention.turn?.tools).toContain("ocw_automation_propose");
    const template = ROUTINE_TEMPLATES[2];
    const request = AgentChannelAutomationPropose.parse({
      agentId: bot.id,
      eventId: mention.eventId,
      name: template.name,
      instructions: template.instructions,
      routineTemplate: template.id,
      schedule: { cron: template.cron, timeZone: "UTC" },
      target: { kind: "dm" },
    });
    const proposal = AgentChannelAutomationProposeResponse.parse(
      (await cell.request("POST", "/automations/propose", request)).body,
    );
    if (!proposal.ok) throw new Error(`Routine not proposed (${proposal.code})`);
    await cell.request("POST", `/turns/${mention.eventId}/done`, { agentId: bot.id, outcome: "replied" });
    expect((await list()).items.find((x) => x.templateId === "ideas")).toMatchObject({
      automation: null,
      pendingApprovalId: proposal.approvalId,
    });
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const card = page.getByTestId("agent-card").filter({ hasText: template.name });
    await card.getByTestId("agent-card-create").click();
    await page.getByTestId("agent-card-confirm-submit").click();
    await expect(card.getByTestId("agent-card-status")).toHaveText("Created");
    const ideas = (await saved()).find((i) => i.templateId === "ideas")?.automation;
    if (!ideas || !programmed.automation) throw new Error("The approved schedule was not saved");
    const fire = async (id: string) => {
      const res = await sam.post(`/api/v1/automations/${id}/run`);
      expect(res.status()).toBe(202);
      return RunAutomationResponse.parse(await res.json()).runId;
    };
    const runId = await fire(ideas.id);
    const event = await cell.waitFor(
      (ev) =>
        ev.type === "agent.automation_run.v1" &&
        AgentAutomationRunEvent.safeParse(ev.data).data?.automationRun.runId === runId,
      30000,
    );
    const ideaRun = AgentAutomationRunEvent.parse(event.data);
    for (const name of ["ocw_automation_propose", "ocw_task_start", "ocw_reminder_create"])
      expect(ideaRun.turn?.tools).not.toContain(name);
    expect(
      (await cell.request("POST", "/automations/propose", { ...request, eventId: ideaRun.eventId })).body,
    ).toMatchObject({ ok: false });
    await cell.request("POST", `/turns/${ideaRun.eventId}/done`, { agentId: bot.id, outcome: "replied" });
    expect(await saved()).toHaveLength(3);
    const policy = "/api/v1/bot-policy";
    const current = await parsed(await admin.get(policy), BotPolicyView);
    try {
      await parsed(
        await admin.put(policy, { data: { personalAllowedModels: ["mock/mock-2"] } }),
        BotPolicyView,
      );
      const skipped = await fire(programmed.automation.id);
      await page.goto(`${BASE_URL}/agent/notices`);
      await expect(
        page.getByTestId("notice-row").filter({ hasText: "no longer allowed" }).first(),
      ).toBeVisible({ timeout: 30000 });
      expect(
        (
          await asSuperuser("select status, reason, agent_event_id from app.automation_runs where id=$1", [
            skipped,
          ])
        ).rows,
      ).toEqual([{ status: "skipped", reason: "model_not_allowed", agent_event_id: null }]);
    } finally {
      await parsed(
        await admin.put(policy, { data: { personalAllowedModels: current.personalAllowedModels } }),
        BotPolicyView,
      );
    }
  } finally {
    await context.close();
    await cell.stop();
    await sam.dispose();
    await admin.dispose();
  }
});
