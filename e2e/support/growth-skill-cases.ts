import { type APIRequestContext, expect, type Page } from "@playwright/test";
import {
  GrowthExampleSet,
  GrowthImprovement,
  GrowthImprovements,
} from "../../packages/contracts/src/learning";
import { SkillVersionView } from "../../packages/contracts/src/skill-store";
import { memoryGrowthSteps as t, aiUsageRecords as u } from "../../packages/db/src/schema/app";
import { createTenantDb } from "../../packages/db/src/tenant";
import { BASE_URL } from "./actors";
import { openPersonalAgentChat } from "./bot-tools";
import { askOwnerAgent } from "./growth-night";
import { growthScreen } from "./growth-screens";
import { type GrowthSession, received } from "./memory-growth";
import { seedPersonalSkill } from "./skills";

export const feedbackText = "List the outcome before the next action.";
export const teamFeedback = "Include the next step in the team report.";
export const privatePrompt = "Personal example for release notes.";
export const skillRoot = (id: string) => `/api/v1/skills/${id}`;
export const draft = (name: string) => ({
  name,
  title: "Release notes",
  description: "Prepare a concise update on a release.",
  body: "Start with pending.",
});
export type ExamplesMode = "improve" | "regress" | "missing" | "incomplete" | "shared";
export async function readVersions(api: APIRequestContext, id: string) {
  return SkillVersionView.array().parse(
    await (await received(api.get(`${skillRoot(id)}/versions`), "Read the published versions")).json(),
  );
}
export async function readExamples(api: APIRequestContext, id: string) {
  return GrowthExampleSet.parse(
    await (await received(api.get(`${skillRoot(id)}/examples`), "Read the saved checks")).json(),
  );
}
export async function saveExamples(page: Page, api: APIRequestContext, id: string, mode: ExamplesMode) {
  await page.goto(`${BASE_URL}/skills/${id}`);
  const form = page.getByRole("region", { name: "Saved examples" });
  await expect(form).toBeVisible({ timeout: 25000 });
  await expect(form).toContainText(mode === "shared" ? "owner and maintainers" : "Only you can see");
  await expect(form).toContainText("0 of 8");
  if (mode === "missing") return readExamples(api, id);
  const first =
    mode === "shared"
      ? "Prepare a release report for the team."
      : mode === "incomplete"
        ? "[[growth:mismatch]] Draft a release summary."
        : privatePrompt;
  const rows = [
    { label: "Start with the outcome", prompt: first, required: "done\nnext step", forbidden: "pending" },
  ];
  if (mode === "regress")
    rows.push({
      label: "Keep a status label",
      prompt: "Retain the weekly status label.",
      required: "status",
      forbidden: "",
    });
  for (const [index, row] of rows.entries()) {
    const add = form.getByRole("button", { name: "Add example" });
    await add.focus();
    await add.press("Enter");
    const group = form.getByRole("group", { name: `Example ${index + 1}` });
    await group.getByLabel("Label", { exact: true }).fill(row.label);
    await group.getByLabel("Prompt", { exact: true }).fill(row.prompt);
    await group.getByLabel("Required words").fill(row.required);
    await group.getByLabel("Forbidden words").fill(row.forbidden);
  }
  const saved = page.waitForResponse(
    (res) => new URL(res.url()).pathname === `${skillRoot(id)}/examples` && res.request().method() === "PUT",
  );
  await form.getByRole("button", { name: "Save examples" }).click();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(form).toContainText(`${rows.length} of 8`);
  const stored = await readExamples(api, id);
  expect(stored.revision).toBe(1);
  expect(
    stored.examples.map(({ label, prompt, required, forbidden }) => ({
      label,
      prompt,
      required: required.join("\n"),
      forbidden: forbidden.join("\n"),
    })),
  ).toEqual(rows);
  if (mode === "regress") {
    const anchor = form.getByRole("group", { name: "Example 1" }).getByLabel("Label", { exact: true });
    await anchor.focus();
    await growthScreen(page, "examples", { root: 'section[aria-label="Saved examples"]', anchor });
  }
  return stored;
}

export async function improvements(api: APIRequestContext, id: string) {
  return GrowthImprovements.parse(
    await (await received(api.get(`${skillRoot(id)}/improvements`), "Read skill comparisons")).json(),
  ).items;
}
export async function readReport(api: APIRequestContext, id: string, key: string) {
  return GrowthImprovement.parse(
    await (
      await received(api.get(`${skillRoot(id)}/improvements/${key}`), "Inspect a proposed change")
    ).json(),
  );
}
export async function comparison(page: Page, report: GrowthImprovement) {
  await page.goto(`${BASE_URL}/skills/${report.skillId}?improvement=${report.id}`);
  const panel = page.getByTestId("growth-comparison");
  await expect(panel).toBeVisible({ timeout: 30000 });
  await expect(panel.getByRole("status", { name: "Evaluation result", exact: true })).toBeVisible({
    timeout: 30000,
  });
  await expect(panel).toContainText(report.changelog);
  await expect(panel).toContainText(`Example revision ${report.evaluation.revision}`);
  await expect(panel).not.toContainText(privatePrompt);
  await expect(panel).not.toContainText(feedbackText);
  return panel;
}

/** The owner's usage dashboard aggregates by model. Verify the underlying two billable
 * subjects with a read-only projection in the isolated database, never a state change. */
export async function checkUsage(s: GrowthSession, runId: string, purposes: string[]) {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("The isolated runner must provide an app connection.");
  const url = URL.parse(raw);
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/ocw_e2e" ||
    url.username !== "ocw_app"
  )
    throw new Error("Run this check on the local isolated database as the application role.");
  const me = (await (await received(s.owner.get("/api/v1/me"), "Resolve the billed tenant")).json()) as {
    organization: { id: string };
    user: { id: string };
  };
  expect(me.user.id).toBe(s.ids.owner);
  const db = createTenantDb(raw, { max: 1 });
  const rows = await db
    .withTenant({ organizationId: me.organization.id, userId: me.user.id }, async (tx) => {
      const steps = (
        await tx
          .select({ id: t.id, purpose: t.purpose, run: t.runId, agent: t.agentId, model: t.model })
          .from(t)
      )
        .filter(
          (step) =>
            step.agent === s.nova.id &&
            step.run === runId &&
            ["baseline", "candidate"].includes(step.purpose),
        )
        .sort((a, b) => a.purpose.localeCompare(b.purpose));
      const usage = await tx.select({ subject: u.subjectId, payer: u.requesterUserId, kind: u.kind }).from(u);
      return steps.flatMap((step) =>
        usage.filter((item) => item.subject === step.id).map((item) => ({ ...step, ...item })),
      );
    })
    .finally(() => db.close());
  expect(rows.map((x) => x.purpose)).toEqual(purposes);
  expect(new Set(rows.map((x) => x.id)).size).toBe(rows.length);
  for (const row of rows) {
    expect(row).toMatchObject({ payer: s.ids.owner, kind: "skill_evaluation", model: { backend: "mock" } });
    expect(row.model).toEqual(rows[0]!.model);
  }
}
export async function exerciseSkill(s: GrowthSession, page: Page, mode: ExamplesMode) {
  await s.enroll({ memory: false, skills: true });
  const name = "release-notes";
  const { skillId } = await seedPersonalSkill(s.owner, draft(name));
  const initial = await readVersions(s.owner, skillId);
  expect(initial).toMatchObject([{ seq: 1, labels: expect.arrayContaining(["stable"]) }]);
  const saved = await saveExamples(page, s.owner, skillId, mode);
  await openPersonalAgentChat(page, s.nova.id, s.nova.dmId);
  const selection = page.getByRole("combobox", { name: "Feedback on a skill" });
  await expect(selection).toHaveCount(0);
  const invocation = await askOwnerAgent(s, page, `/${name} Summarize the release.`);
  await expect(page.getByTestId("invoked-skill-chip")).toHaveAttribute("data-state", "used", {
    timeout: 20000,
  });
  await selection.selectOption(invocation);
  await expect(page.getByRole("combobox", { name: "Feedback type" })).toHaveValue("correction");
  await askOwnerAgent(s, page, feedbackText);
  await expect(selection).toHaveValue("");
  const runId = await s.tick();
  await s.finished(runId);
  const items = await improvements(s.owner, skillId);
  expect(items).toHaveLength(1);
  const report = await readReport(s.owner, skillId, items[0]!.id);
  expect(report).toMatchObject({
    baseVersionId: initial[0]!.id,
    baseHash: initial[0]!.manifestSha256,
    trigger: "nightly",
    shared: false,
    base: expect.stringContaining("Start with pending."),
    candidate: expect.stringContaining("Lead with Done."),
    evaluation: { revision: saved.revision },
  });
  expect(report.candidateHash).not.toBe(report.baseHash);
  expect(JSON.stringify(report)).not.toContain(privatePrompt);
  expect(JSON.stringify(report)).not.toContain(feedbackText);
  for (const other of [s.admin, s.reviewer, s.outsider]) {
    for (const path of ["examples", "improvements", `improvements/${report.id}`]) {
      expect((await other.get(`${skillRoot(skillId)}/${path}`)).status()).toBe(404);
    }
  }
  expect(await readVersions(s.owner, skillId)).toEqual(initial);
  return { runId, skillId, initial, report, saved };
}
export async function heldDecision(s: GrowthSession, report: GrowthImprovement) {
  expect(report.messageId).toBeTruthy();
  expect(report.approvalId).toBeTruthy();
  const root = `/api/v1/cards/${report.messageId}`;
  const card = (await (await received(s.owner.get(root), "Read the save card")).json()) as {
    approval: { actionHash: string };
  };
  const data = { outcome: "approved", actionHash: card.approval.actionHash };
  expect((await s.reviewer.post(`${root}/decision`, { data })).status()).toBeGreaterThanOrEqual(400);
  return () => s.owner.post(`${root}/decision`, { data });
}
export async function saveImprovement(s: GrowthSession, page: Page, report: GrowthImprovement) {
  const replay = await heldDecision(s, report);
  const panel = await comparison(page, report);
  await expect(panel.getByRole("status", { name: "Evaluation result", exact: true })).toContainText(
    "Improvement",
  );
  const open = panel.getByRole("link", { name: "Open save card" });
  await expect(open).toHaveAttribute("href", `/agent/c/${report.conversationId}?m=${report.messageId}`);
  await open.click();
  const message = page.locator(`[data-testid="message"][data-message-id="${report.messageId}"]`);
  const save = message.getByTestId("skill-card-save");
  await expect(save).toBeVisible({ timeout: 30000 });
  await save.focus();
  await save.press("Enter");
  const card = message.getByTestId("agent-card");
  await expect(card).toHaveAttribute("data-approval-status", "applied", { timeout: 30000 });
  await expect(card.getByTestId("skill-card-facts")).toHaveCount(0);
  expect((await replay()).status()).toBeGreaterThanOrEqual(400);
  await page.reload();
  await expect(card).toHaveAttribute("data-approval-status", "applied", { timeout: 30000 });
  await expect(card.getByRole("status")).toHaveText("Applied");
  await expect(save).toHaveCount(0);
  expect(await readVersions(s.owner, report.skillId)).toMatchObject([
    { seq: 2, labels: expect.arrayContaining(["stable"]), manifestSha256: report.candidateHash },
    { seq: 1, id: report.baseVersionId, manifestSha256: report.baseHash },
  ]);
  expect(await improvements(s.owner, report.skillId)).toMatchObject([{ id: report.id, state: "applied" }]);
}
