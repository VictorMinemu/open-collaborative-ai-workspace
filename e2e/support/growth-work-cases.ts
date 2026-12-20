import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { Agent } from "../../packages/contracts/src/agent";
import { Message } from "../../packages/contracts/src/chat";
import { GrowthImprovementSummary } from "../../packages/contracts/src/learning";
import {
  SessionSkillsView,
  SkillDetailView,
  SkillReviewView,
} from "../../packages/contracts/src/skill-store";
import { BASE_URL } from "./actors";
import { addBot, waitBotReady } from "./automations";
import { messageRow } from "./chat";
import { growthTrace, setupTeamChat } from "./growth-night";
import { growthScreen } from "./growth-screens";
import {
  checkUsage,
  comparison,
  draft,
  feedbackText,
  improvements,
  readReport,
  readVersions,
  saveExamples,
  skillRoot,
  teamFeedback,
} from "./growth-skill-cases";
import { type GrowthSession, received, sendTyped } from "./memory-growth";
import { publishSkill, seedPersonalSkill } from "./skills";
import type { FakeDeviceHandle } from "./work-zone-device";

export const sessionPath = (id: string) => `/api/v1/work-sessions/${id}`;
export async function sessionDetail(s: GrowthSession, id: string) {
  return (await (await received(s.owner.get(sessionPath(id)), "Read the Work Zone session")).json()) as {
    session: { status: string };
    prompts: { id: string; status: string }[];
  };
}
export async function openWork(
  s: GrowthSession,
  page: Page,
  device: FakeDeviceHandle,
  skillId: string,
  versionId: string,
) {
  const response = await received(
    s.owner.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: "Prepare release notes",
      },
    }),
    "Start a private session",
  );
  const id = ((await response.json()) as { id: string }).id;
  const skills = async () =>
    SessionSkillsView.parse(
      await (await received(s.owner.get(`${sessionPath(id)}/skills`), "Read the applied bundle")).json(),
    );
  await expect.poll(async () => (await skills()).state, { timeout: 45000 }).toBe("loaded");
  expect((await skills()).skills).toContainEqual(
    expect.objectContaining({ id: skillId, feedbackVersionId: versionId }),
  );
  expect((await s.outsider.get(`${sessionPath(id)}/skills`)).status()).toBe(404);
  await page.goto(`${BASE_URL}/work-zone/${id}`);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 40000 });
  await expect(page.getByTestId("session-skills-chip")).toHaveAttribute("data-state", "loaded");
  return id;
}
export async function submitWorkFeedback(
  s: GrowthSession,
  page: Page,
  id: string,
  versionId: string,
  capture = false,
) {
  const form = page.getByTestId("composer-form");
  const editor = form.getByTestId("composer");
  const choice = form.getByRole("combobox", { name: "Feedback on a skill" });
  await choice.selectOption(versionId);
  const kind = form.getByRole("combobox", { name: "Feedback type" });
  await expect(kind).toHaveValue("correction");
  await editor.click();
  await editor.pressSequentially(feedbackText);
  await expect(form).toContainText("Your feedback applies to this prompt only.");
  if (capture)
    await growthScreen(page, "completion", {
      root: '[data-testid="composer-form"]',
      anchor: choice,
      ready: async (width) => {
        if (width === 390) {
          for (const target of [choice, kind]) {
            const bounds = await target.boundingBox();
            expect(bounds?.width).toBeGreaterThanOrEqual(44);
            expect(bounds?.height).toBeGreaterThanOrEqual(44);
          }
        }
        await expect(choice).toHaveValue(versionId);
        await expect(editor).toHaveValue(feedbackText);
        await expect(kind).toHaveValue("correction");
      },
    });
  const reply = page.waitForResponse(
    (resp) =>
      new URL(resp.url()).pathname === `${sessionPath(id)}/prompts` && resp.request().method() === "POST",
  );
  await form.getByTestId("send-prompt").click();
  const queued = await reply;
  expect(queued.ok()).toBe(true);
  expect(queued.request().postDataJSON()).toMatchObject({
    learningInput: { kind: "typed", feedback: { kind: "correction", skillVersionId: versionId } },
  });
  const prompt = ((await queued.json()) as { id: string }).id;
  await expect
    .poll(async () => (await sessionDetail(s, id)).prompts.find((p) => p.id === prompt)?.status, {
      timeout: 45000,
    })
    .toBe("completed");
  await expect(choice).toHaveValue("");
  await expect(kind).toHaveCount(0);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle");
}
export async function stopWork(s: GrowthSession, device: FakeDeviceHandle, id: string) {
  await device.shutdown();
  await expect
    .poll(async () => (await sessionDetail(s, id)).session.status, { timeout: 30000 })
    .toBe("completed");
}
export async function completedReport(s: GrowthSession, skillId: string) {
  await expect.poll(async () => (await s.settings()).latest?.trigger, { timeout: 60000 }).toBe("completion");
  const runId = (await s.settings()).latest!.id;
  const result = await s.finished(runId);
  expect(result.steps.map((x) => x.purpose).sort()).toEqual(["baseline", "candidate", "completion"]);
  expect(result.calls).toBe(3);
  expect(result.changes).toHaveLength(0);
  const items = await improvements(s.owner, skillId);
  expect(items).toMatchObject([{ state: "pending", trigger: "completion" }]);
  const report = await readReport(s.owner, skillId, items[0]!.id);
  expect(report).toMatchObject({
    trigger: "completion",
    shared: false,
    evaluation: { status: "complete", wins: 1, regressions: 0 },
  });
  await checkUsage(s, runId, ["baseline", "candidate"]);
  return report;
}

export const skillDetails = async (api: APIRequestContext, id: string) =>
  SkillDetailView.parse(
    await (await received(api.get(skillRoot(id)), "Check the current version and pin")).json(),
  );
export const reviewDetails = async (api: APIRequestContext, reviewId: string) =>
  SkillReviewView.parse(
    await (
      await received(api.get(`/api/v1/skill-reviews/${reviewId}`), "Read the hash-bound publication")
    ).json(),
  );

export async function teamProcedure(s: GrowthSession, page: Page, slug: string) {
  const { unitId, channelId, scopeId } = await setupTeamChat(s, {
    unitName: `Release planning ${slug}`,
    channelName: `release-${slug}`,
  });
  const name = `team-report-${slug}`;
  const { skillId } = await seedPersonalSkill(s.owner, { ...draft(name), title: "Team release report" });
  await publishSkill(s.owner, s.reviewer, skillId, { kind: "unit", unitId });
  const [base] = await readVersions(s.owner, skillId);
  if (!base) throw Error("Missing the published version.");
  const install = `${skillRoot(skillId)}/install`;
  if ((await skillDetails(s.owner, skillId)).viewer.canInstall)
    await received(s.owner.post(install, { data: { channel: "stable" } }), "Install the team skill");
  await received(
    s.owner.patch(install, { data: { channel: "stable", pinnedVersionId: base.id } }),
    "Pin the current team version",
  );
  expect((await skillDetails(s.owner, skillId)).viewer.pinnedVersion?.seq).toBe(base.seq);
  const bot = `Scout ${slug}`;
  const created = await received(
    s.admin.post("/api/v1/agents", {
      data: {
        name: bot,
        description: "Helps the release team.",
        instructions: "Answer briefly.",
        modelProvider: "mock",
        modelId: "mock-1",
        unitId,
      },
    }),
    "Create the team agent",
  );
  const { id: agentId, username } = Agent.parse(await created.json());
  await received(
    s.admin.post(`/api/v1/agents/${agentId}/skills`, { data: { skillId } }),
    "Install the team procedure on the agent",
  );
  await addBot(s.admin, channelId, agentId);
  await waitBotReady(s.owner, agentId);
  await saveExamples(page, s.owner, skillId, "shared");
  await s.enroll({ memory: false, skills: true, sharedScopeId: scopeId });
  return { unitId, channelId, agentId, skillId, name, username, base };
}

type Team = Awaited<ReturnType<typeof teamProcedure>>;
export async function teamCorrection(s: GrowthSession, page: Page, team: Team) {
  const { name, agentId, username, channelId } = team;
  const first = s.cell.doneReports.length;
  const response = await received(
    s.owner.post(`/api/v1/conversations/${channelId}/messages`, {
      data: { body: `/${name} @${username} Prepare our update` },
    }),
    "Invoke the installed procedure in the private team channel",
  );
  const command = Message.parse(await response.json());
  expect(command.mentions).toEqual([{ kind: "agent", id: agentId }]);
  await expect
    .poll(
      () =>
        s.cell.doneReports
          .slice(first)
          .filter((t) => t.agentId === agentId)
          .map((t) => t.outcome),
      { timeout: 45000 },
    )
    .toEqual(["replied"]);
  await page.goto(`${BASE_URL}/chat/${channelId}`);
  await expect(messageRow(page, command.id).getByTestId("invoked-skill-chip")).toHaveAttribute(
    "data-state",
    "used",
    { timeout: 25000 },
  );
  const selector = page.getByRole("combobox", { name: "Feedback on a skill" });
  await selector.selectOption(command.id);
  await expect(page.getByRole("combobox", { name: "Feedback type" })).toHaveValue("correction");
  await sendTyped(page, channelId, teamFeedback);
  await expect(selector).toHaveValue("");
}
export async function teamComparison(s: GrowthSession, team: Team) {
  const { skillId, base } = team;
  const first = (await growthTrace()).length;
  const runId = await s.tick();
  await s.finished(runId);
  const calls = (await growthTrace()).slice(first);
  expect(calls.map((x) => x.purpose)).toEqual(["shared", "baseline", "candidate"]);
  expect(calls.map((x) => x.signals)).toEqual([["w2"], [], []]);
  await checkUsage(s, runId, ["baseline", "candidate"]);
  const items = await improvements(s.reviewer, skillId);
  expect(items).toMatchObject([{ trigger: "nightly", state: "pending" }]);
  const report = await readReport(s.reviewer, skillId, items[0]!.id);
  expect(report).toMatchObject({
    shared: true,
    canRequestReview: true,
    approvalId: null,
    reviewId: null,
    baseVersionId: base.id,
    baseHash: base.manifestSha256,
    evaluation: { wins: 1, regressions: 0 },
  });
  expect(JSON.stringify(report)).not.toContain(teamFeedback);
  expect(JSON.stringify(report)).not.toContain(feedbackText);
  const root = `${skillRoot(skillId)}/improvements/${report.id}`;
  expect((await s.outsider.get(root)).status()).toBe(404);
  const request = (api: APIRequestContext, digest = report.digest) =>
    api.post(`${root}/decision`, { data: { action: "request_review", digest } });
  expect((await request(s.outsider)).status()).toBeGreaterThanOrEqual(400);
  expect((await request(s.reviewer, "a".repeat(64))).status()).toBe(409);
  expect(await skillDetails(s.owner, skillId)).toMatchObject({ stable: { seq: base.seq }, candidate: null });
  expect(await readVersions(s.owner, skillId)).toHaveLength(1);
  return { root, report, request };
}

export async function requestPublication(
  s: GrowthSession,
  page: Page,
  team: Team,
  pending: Awaited<ReturnType<typeof teamComparison>>,
) {
  const panel = await comparison(page, pending.report);
  const button = panel.getByRole("button", { name: "Request review" });
  await button.focus();
  const reply = page.waitForResponse(
    (res) => res.request().method() === "POST" && new URL(res.url()).pathname === `${pending.root}/decision`,
    { timeout: 30000 },
  );
  await button.press("Enter");
  const sent = await reply;
  expect(sent.status()).toBe(200);
  expect(sent.request().postDataJSON()).toEqual({ action: "request_review", digest: pending.report.digest });
  expect(GrowthImprovementSummary.parse(await sent.json())).toMatchObject({
    id: pending.report.id,
    state: "pending",
  });
  const publication = panel.getByRole("link", { name: "Open publication review", exact: true });
  await expect(publication).toBeVisible({ timeout: 30000 });
  expect((await pending.request(s.reviewer)).status()).toBe(409);
  const staged = await readReport(s.admin, team.skillId, pending.report.id);
  expect(staged).toMatchObject({
    canRequestReview: false,
    digest: pending.report.digest,
    candidateHash: pending.report.candidateHash,
  });
  if (!staged.reviewId) throw Error("A separate review was not started.");
  const reviewId = staged.reviewId;
  await expect(publication).toHaveAttribute("href", `/skills/${team.skillId}?review=${reviewId}`);
  const review = await reviewDetails(s.admin, reviewId);
  expect(review).toMatchObject({
    mayDecide: true,
    manifestSha: pending.report.candidateHash,
    growthSuggestionId: staged.id,
    status: "pending",
  });
  expect((await reviewDetails(s.reviewer, reviewId)).mayDecide).toBe(false);
  const approve = (api: APIRequestContext, manifestSha = review.manifestSha) =>
    api.post(`/api/v1/skill-reviews/${reviewId}/decision`, { data: { manifestSha, outcome: "approve" } });
  for (const other of [s.outsider, s.reviewer])
    expect((await approve(other)).status()).toBeGreaterThanOrEqual(400);
  expect((await approve(s.admin, team.base.manifestSha256)).status()).toBeGreaterThanOrEqual(400);
  const detail = await skillDetails(s.admin, team.skillId);
  expect(detail).toMatchObject({ stable: { seq: team.base.seq }, candidate: { seq: team.base.seq + 1 } });
  return { reviewId, approve, staged };
}
export async function competingChange(s: GrowthSession, skillId: string) {
  const root = skillRoot(skillId);
  const working = await received(
    s.owner.get(`${root}/versions/working/files/SKILL.md`),
    "Read the editable file",
  );
  const { sha256, text } = (await working.json()) as { sha256: string; text: string };
  await received(
    s.owner.put(`${root}/working/files/SKILL.md`, {
      data: { text: `${text}\nUse the release manager’s approved structure.\n`, baseSha: sha256 },
    }),
    "Edit the team procedure",
  );
  await received(
    s.owner.post(`${root}/working/save`, {
      data: { bump: "patch", changelog: "Use the approved structure." },
    }),
    "Save an independent candidate",
  );
}
