import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { clearPendingApprovals, proposeWorkZoneFromDm } from "../support/approvals";
import { cellToken } from "../support/cell-token";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { captureReview, expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, API_URL } from "./env";

/**
 * ADR-0154: Sam's agent proposes a session on a service device someone else owns. One press on the card asks that
 * owner; the card waits and says for whom, the owner finds the request from the notice, and their approval starts the
 * session on the proposed device and project. Asking the agent again while it waits puts no second card on screen, and a
 * refusal says so on the card. Real daemon in fake-runtime mode, fake cell, no model.
 */

test.describe.configure({ mode: "serial" });

const DEVICE = "Server One";
const PROJECT = "yt-research";
const PROMPT = [
  "List every video of the channel where Juan appears.",
  "1. Read the channel's video list.",
  "2. Open the transcript of each video.",
  "3. Search for his name and how he introduces himself.",
  "4. Save the title, the link and the minute.",
  "5. Write the result to videos.md and stop.",
].join("\n");

// This spec's own standard member: the shared Sam (`actors.ts`) is a developer in every other spec of a run.
const SAM: Actor = { name: "Sam Standard", email: "sam-0154@ocw.test", password: "sam-e2e-password-123" };

let admin: APIRequestContext;
let samApi: APIRequestContext;
let samId: string;
let cell: FakeCellPlugin;
let device: FakeDeviceHandle | null = null;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  admin = await apiAs(ADMIN);
  samId = await ensureMember(admin, SAM, "standard");
  samApi = await apiAs(SAM);
  cell = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: true });
  await cell.start();
  device = await startFakeDevice(admin, { name: DEVICE, projectName: PROJECT, host: "service" });
  const shared = await admin.patch(`/api/v1/devices/${device.deviceId}`, { data: { shared: true } });
  expect(shared.ok(), await shared.text()).toBe(true);
});

test.afterAll(async () => {
  await device?.stop();
  await cell?.stop();
  await samApi?.dispose();
  await admin?.dispose();
});

async function freshBot(): Promise<{ id: string; dmId: string }> {
  await clearPendingApprovals(samApi);
  const listed = (await (await samApi.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; scope: string; ownerUserId: string | null }>;
  };
  for (const a of listed.agents.filter((x) => x.scope === "personal" && x.ownerUserId === samId))
    expect((await samApi.delete(`/api/v1/agents/${a.id}`)).ok()).toBe(true);
  const res = await samApi.post("/api/v1/agents/personal", {
    data: { instructions: "Answer briefly.", modelProvider: "mock", modelId: "mock-1" },
  });
  expect(res.ok(), "create Sam's personal agent").toBe(true);
  const body = (await res.json()) as { agent: { id: string }; dmId: string };
  return { id: body.agent.id, dmId: body.dmId };
}

const cards = (page: Page) =>
  page.locator('[data-testid="agent-card"]').filter({ has: page.getByTestId("agent-card-wz-project") });

test("one press on the card asks the owner of the device, and their yes starts the session", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  if (!device) throw new Error("no device");
  const w = info.project.name === "mobile" ? "390" : "1440";
  const bot = await freshBot();
  const sam = await openAs(browser, SAM, info.project.name);
  const owner = await openAs(browser, ADMIN, info.project.name);
  try {
    const target = { projectId: device.projectId, deviceId: device.deviceId, prompt: PROMPT };
    const id = await proposeWorkZoneFromDm(sam.page, cell, {
      ...target,
      dmId: bot.dmId,
      agentId: bot.id,
      says: "Launch the session",
      another: false,
    });
    const card = cards(sam.page).first();
    await expect(card.getByTestId("agent-card-status")).toHaveText("Proposed", { timeout: 15_000 });
    await expect(card.getByTestId("agent-card-wz-device")).toContainText(DEVICE);
    // Nothing is folded while the card waits for Sam: the last step of the prompt is on screen.
    const prompt = card.getByTestId("agent-card-wz-prompt");
    await expect(prompt).toContainText("5. Write the result to videos.md and stop.");
    expect(
      await prompt.evaluate((el) =>
        [el, ...el.querySelectorAll("*")].every(
          (n) => n.scrollHeight <= n.clientHeight + 1 || n.clientHeight === 0,
        ),
      ),
    ).toBe(true);
    await expect(card.getByRole("button", { name: /show (more|all)/i })).toHaveCount(0);
    await card.getByTestId("agent-card-start").scrollIntoViewIfNeeded();
    await captureReview(sam.page, `proposal-owner-1-proposed-${w}`);

    // One press, no second dialog.
    await card.getByTestId("agent-card-start").click();
    await expect(card.getByTestId("agent-card-status")).toHaveText("Waiting for owner", { timeout: 15_000 });
    await expect(sam.page.getByTestId("agent-card-confirm")).toHaveCount(0);
    await expect(card.getByTestId("agent-card-wz-waiting")).toContainText(
      `Waiting for ${ADMIN.name} to allow it on ${DEVICE}. The session starts by itself when they do.`,
    );
    await expect(card.getByTestId("agent-card-start")).toHaveCount(0);
    await expectNoSidewaysScroll(sam.page, `waiting ${w}`);
    await expectTouchTargets(sam.page, card);
    await expectNoSeriousA11y(sam.page, '[data-testid="agent-card"]');
    await captureReview(sam.page, `proposal-owner-2-waiting-${w}`);

    // Asking again while it waits: the same proposal, no second card.
    const again = await proposeWorkZoneFromDm(sam.page, cell, {
      ...target,
      says: "Launch the session, please",
      another: false,
    });
    expect(again).toBe(id);
    await expect(cards(sam.page)).toHaveCount(1);

    // The owner gets there from the notice and says yes once.
    await owner.page.goto(`${BASE_URL}/agent/notices`);
    const notice = owner.page
      .getByTestId("notice-row")
      .filter({ hasText: `${SAM.name} asks to start a session on ${DEVICE}.` })
      .first();
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await captureReview(owner.page, `proposal-owner-3-notice-${w}`);
    await notice.getByRole("link").click();
    await expect(owner.page).toHaveURL(/\/settings\/devices/);
    const request = owner.page
      .getByTestId("device-card")
      .filter({ hasText: DEVICE })
      .getByTestId("host-request");
    await expect(request).toContainText(PROJECT, { timeout: 15_000 });
    await request.scrollIntoViewIfNeeded();
    await captureReview(owner.page, `proposal-owner-4-request-${w}`);
    await request.getByRole("button", { name: "Approve once" }).click();

    // Sam's card moves by itself, without a reload, and leads to the session.
    await expect(card.getByTestId("agent-card-status")).toHaveText("Started", { timeout: 30_000 });
    const open = card.getByTestId("agent-card-open-session");
    await expect(open).toHaveAttribute("href", /^\/work-zone\/[0-9a-f-]{36}$/);
    await open.scrollIntoViewIfNeeded();
    await captureReview(sam.page, `proposal-owner-5-started-${w}`);
    await open.click();
    await expect(sam.page).toHaveURL(/\/work-zone\/[0-9a-f-]{36}$/);
    await expect(sam.page.getByTestId("prompt-bubble").first()).toContainText("where Juan appears", {
      timeout: 30_000,
    });
    await captureReview(sam.page, `proposal-owner-6-session-${w}`);
    const sessionId = new URL(sam.page.url()).pathname.split("/").at(-1);
    const session = (await (await samApi.get(`/api/v1/work-sessions/${sessionId}`)).json()) as {
      session: { deviceId: string; projectId: string };
    };
    expect(session.session).toMatchObject({ deviceId: device.deviceId, projectId: device.projectId });
    expect((await samApi.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} })).ok()).toBe(true);
  } finally {
    await sam.context.close();
    await owner.context.close();
  }
});

test("the owner's no ends the card with the reason", async ({ browser }, info) => {
  test.setTimeout(180_000);
  if (!device) throw new Error("no device");
  const w = info.project.name === "mobile" ? "390" : "1440";
  const bot = await freshBot();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    await proposeWorkZoneFromDm(sam.page, cell, {
      dmId: bot.dmId,
      agentId: bot.id,
      projectId: device.projectId,
      deviceId: device.deviceId,
      prompt: PROMPT,
    });
    const card = cards(sam.page).first();
    await card.getByTestId("agent-card-start").click();
    await expect(card.getByTestId("agent-card-status")).toHaveText("Waiting for owner", { timeout: 15_000 });
    const { requests } = (await (await admin.get("/api/v1/work-admissions")).json()) as {
      requests: Array<{ requestId: string; revision: number }>;
    };
    const res = await admin.post(`/api/v1/work-admissions/${requests[0]?.requestId}/decision`, {
      data: { expectedRevision: requests[0]?.revision, decision: "reject" },
    });
    expect(res.ok(), await res.text()).toBe(true);
    await expect(card.getByTestId("agent-card-status")).toHaveText("Failed", { timeout: 30_000 });
    await expect(card.getByTestId("agent-card-failed-reason")).toHaveText(
      `The owner of ${DEVICE} declined this session.`,
    );
    await captureReview(sam.page, `proposal-owner-7-declined-${w}`);
  } finally {
    await sam.context.close();
  }
});
