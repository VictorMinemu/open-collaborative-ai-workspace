import { expect, type Page } from "@playwright/test";
import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import { AutomationList } from "../../packages/contracts/src/automations";
import { SkillListResponse } from "../../packages/contracts/src/skill-store";
import { openPersonalAgentChat } from "./bot-tools";
import { askOwnerAgent, personalScope, reviewOptions, scopeLink } from "./growth-night";
import { putMemoryFile } from "./memory";
import { type GrowthSession, received } from "./memory-growth";

export type PatternKind = "skill" | "automation";
const names = { skill: "Project briefing", automation: "Weekly reminder" };
const cases = {
  skill: [
    "Please prepare a briefing about the garden room.",
    "Write a briefing for the kitchen team.",
    "Draft a briefing about our summer menu.",
  ],
  automation: [
    "I need a weekly reminder to check the shift plan.",
    "Set a weekly reminder to update the kitchen rota.",
    "Please set a weekly reminder for our group update.",
  ],
};
export async function collection(s: GrowthSession) {
  const { groups } = SkillListResponse.parse(
    await (await received(s.owner.get("/api/v1/skills?tab=mine"), "List my skills")).json(),
  );
  const skills = groups
    .flatMap((group) => group.rows)
    .filter(
      (r) =>
        r.id !== null &&
        r.scope.kind === "personal" &&
        r.owner?.id === s.ids.owner &&
        r.name === "project-briefing",
    );
  const { automations } = AutomationList.parse(
    await (await received(s.owner.get("/api/v1/automations"), "List my automations")).json(),
  );
  const schedules = automations.filter(
    (item) => item.name === names.automation && item.agent.id === s.nova.id,
  );
  return { skills, schedules };
}
export async function makeSuggestion(s: GrowthSession, page: Page, kind: PatternKind, count = 3) {
  const scope = await personalScope(s);
  await putMemoryFile(
    s.owner,
    scope,
    "MEMORY.md",
    "# Friday handoff\n\nConfirm our delivery time before the next shift.",
  );
  const p = await s.enroll({ memory: false, patterns: true });
  await openPersonalAgentChat(page, s.nova.id, s.nova.dmId);
  const sent = new Set<string>();
  for (const text of cases[kind].slice(0, count)) {
    const path = `/api/v1/conversations/${s.nova.dmId}/messages`;
    const pending = page.waitForRequest(
      (req) => new URL(req.url()).pathname === path && req.method() === "POST",
    );
    const id = await askOwnerAgent(s, page, text);
    sent.add(id);
    const original = (await pending).postDataJSON() as { clientMessageId: string };
    expect(original.clientMessageId).toBeTruthy();
    if (sent.size === 2) {
      // Deliver the exact same client message a second time. It must keep its
      // original id and cannot cross the three-observation threshold.
      const duplicate = await received(s.owner.post(path, { data: original }), "Retry the second send");
      expect(((await duplicate.json()) as { id: string }).id).toBe(id);
    }
  }
  expect(sent.size).toBe(count);
  const runId = await s.tick();
  const run = await s.finished(runId);
  expect(run).toMatchObject({ calls: 1, state: "completed", changes: [] });
  expect(run.suggestions).toHaveLength(count < 3 ? 0 : 1);
  expect(await collection(s)).toEqual({ skills: [], schedules: [] });
  expect((await s.outsider.get(`${s.root}/runs/${runId}`)).status()).toBe(404);
  const item = run.suggestions[0];
  if (item) {
    expect(item).toMatchObject({
      action: kind,
      state: "pending",
      name: names[kind],
      observations: count,
      conversationId: s.nova.dmId,
    });
    expect(item.approvalId).toBeTruthy();
    expect(item.messageId).toBeTruthy();
    expect((await s.reviewer.get(`/api/v1/cards/${item.messageId}`)).status()).toBe(404);
    expect((await s.outsider.get(`/api/v1/approvals/${item.approvalId}`)).status()).toBe(404);
  }
  const api = `/api/v1/approvals/${item?.approvalId}`;
  const approval = item
    ? ApprovalDetail.parse(await (await received(s.owner.get(api), "Open the live decision")).json())
    : null;
  const decide = () =>
    s.owner.post(`/api/v1/cards/${item!.messageId}/decision`, {
      data: { outcome: "approved", actionHash: approval!.actionHash },
    });
  return { scope, runId, item, revision: p.revision, decide };
}

export async function openSuggestion(page: Page, scope: string) {
  await page.goto(scopeLink(scope));
  return expandSuggestion(page);
}
export async function expandSuggestion(page: Page) {
  const options = await reviewOptions(page);
  const history = options.getByRole("button", { name: "Review history", exact: true });
  if ((await history.getAttribute("aria-expanded")) !== "true") await history.click();
  const review = options.getByRole("button", { name: /Nightly review/ }).first();
  if ((await review.getAttribute("aria-expanded")) !== "true") await review.click();
  // This row only exists after the server has rechecked the source and its decision.
  // A loading view would also satisfy an assertion that a suggestion is absent.
  await expect(options.getByText("Personal review", { exact: true })).toBeVisible({ timeout: 30000 });
  return options;
}

export async function decidePattern(page: Page, kind: PatternKind, messageId: string, apply: boolean) {
  const card = page.locator(
    `[data-testid="message"][data-message-id="${messageId}"] [data-testid="agent-card"]`,
  );
  await expect(card).toBeVisible({ timeout: 30000 });
  if (kind === "skill") {
    await expect(card.getByTestId("skill-card-facts")).toContainText("project-briefing");
    await card.getByTestId(apply ? "skill-card-save" : "skill-card-discard").click();
    await expect(card).toHaveAttribute("data-approval-status", apply ? "applied" : "denied", {
      timeout: 30000,
    });
    await expect(card.getByTestId("skill-card-facts")).toHaveCount(0);
  } else {
    await expect(card.getByTestId("agent-card-title")).toHaveText(`Create “${names.automation}”`, {
      timeout: 30000,
    });
    await card.getByTestId(apply ? "agent-card-create" : "agent-card-discard").click();
    const confirm = page.getByTestId("agent-card-confirm");
    await expect(confirm).toContainText(names.automation);
    await confirm.getByTestId("agent-card-confirm-submit").click();
    await expect(card.getByTestId("agent-card-status")).toContainText(apply ? "Created" : "Discarded", {
      timeout: 20000,
    });
  }
  await page.reload();
  await expect(card).toHaveAttribute("data-approval-status", apply ? "applied" : "denied", {
    timeout: 30000,
  });
  await expect(card.getByTestId(kind === "skill" ? "skill-card-save" : "agent-card-create")).toHaveCount(0);
  if (kind === "automation") {
    await expect(card.getByTestId("agent-card-title")).toHaveText("Automation suggestion");
    await expect(card).not.toContainText(names.automation);
    await expect(card).not.toContainText("Remind me to share the weekly project update.");
  }
}
