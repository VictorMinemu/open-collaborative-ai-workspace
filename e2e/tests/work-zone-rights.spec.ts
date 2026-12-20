import { expect, type Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import {
  WorkSession,
  WorkSessionDetail,
  WorkSessionParticipant,
} from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

const timeout = 20_000;
const draft = "Review a sample change.";
const notice = (page: Page) =>
  page.getByText("You don’t have permission to do that in this session.", { exact: true });
const send = (page: Page) => page.getByTestId("send-prompt");
const composer = (page: Page) => page.getByTestId("composer");
const idle = (page: Page) =>
  expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });
const retained = async (page: Page) => {
  await expect(send(page)).toBeDisabled({ timeout });
  expect((await composer(page).inputValue()) === draft, "unsent draft retained").toBe(true);
};

test("only the requester sees permission denied once", async ({ browser }, info) => {
  test.setTimeout(180_000);
  const tag = info.project.name;
  const admin = await apiAs(ADMIN);
  const rules: string[] = [];
  let manager: Awaited<ReturnType<typeof openAs>> | undefined;
  let requester: Awaited<ReturnType<typeof openAs>> | undefined;
  let device: FakeDeviceHandle | undefined;
  let team: TeamProject | undefined;
  let session: string | undefined;
  const resume = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  try {
    const owner = await userIdOf(admin);
    const reader = await ensureMember(admin, SAM, "developer");
    device = await startFakeDevice(admin, { name: `Rights ${tag}`, projectName: `rights-${tag}` });
    team = await createTeamProject(admin, { name: `Rights ${tag}`, members: [{ userId: reader }] });
    await linkRepo(admin, team.unitId, device.projectId);
    const rule = async (subjectId: string, permission: string, effect: "allow" | "deny") => {
      const result = await admin.post("/api/v1/permission-rules", {
        data: { effect, permission, subjectKind: "user", subjectId, scopeUnitId: team?.unitId },
      });
      expect(result.status(), "project rule").toBe(200);
      rules.push(Id.parse((await result.json()).id));
    };
    await rule(owner, G.FULL_CONTROL, "allow");
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: `Rights ${tag}`,
      },
    });
    expect(created.ok(), "session creation").toBe(true);
    const id = WorkSession.parse(await created.json()).id;
    session = `/api/v1/work-sessions/${id}`;
    const url = `${BASE_URL}/work-zone/${id}`;
    const assign = async (template: "viewer" | "collaborator", expectedRevision: number) => {
      const result = await admin.put(`${session}/participants/${reader}/template`, {
        data: { template, expectedRevision },
      });
      expect(result.status(), "participant assignment").toBe(200);
      const saved = WorkSessionParticipant.parse(await result.json());
      expect(saved.userId === reader && saved.sessionId === id && saved.template === template).toBe(true);
      expect(saved.revision).toBe(expectedRevision + 1);
    };
    manager = await openAs(browser, ADMIN, tag);
    const peer = manager.page;
    await peer.goto(url);
    await idle(peer);
    requester = await openAs(browser, SAM, tag);
    const page = requester.page;
    // Simulate a slow connection on the submitting tab only. An immediate
    // access update would abort the held POST before it reaches the server.
    // The other tab still has to observe the change over its live connection.
    const endpoint = `${API_URL.replace(/^http/, "ws")}/ws`;
    let delayed = false;
    let waiting = 0;
    await page.routeWebSocket(
      (url) => url.origin + url.pathname === endpoint,
      (socket) => {
        const server = socket.connectToServer();
        server.onMessage(async (frame) => {
          if (delayed) {
            waiting++;
            await deliver.promise;
          }
          socket.send(frame);
        });
      },
    );
    const background = await requester.context.newPage();
    for (const tab of [background, page]) {
      await tab.goto(url);
      await idle(tab);
      await composer(tab).fill(draft);
      await expect(send(tab)).toBeEnabled({ timeout });
      await expect(
        tab.getByTestId("session-header").getByTestId("session-viewers").getByTestId("presence-stack"),
      ).toBeVisible({ timeout });
    }

    // Hold only this ordinary submission until the manager's change commits. Both replies
    // and both realtime connections come from the real workspace. No response is fabricated.
    await page.bringToFront();
    const prompts = `${API_URL}${session}/prompts`;
    let sent = 0;
    await page.route(prompts, async (route) => {
      if (route.request().method() === "POST") {
        sent++;
        await resume.promise;
      }
      await route.continue();
    });
    await send(page).click();
    await expect.poll(() => sent, { timeout }).toBe(1);
    delayed = true;
    await assign("viewer", 0);
    await retained(background);
    const response = page.waitForResponse((r) => r.request().method() === "POST" && r.url() === prompts, {
      timeout,
    });
    resume.resolve();
    const refusal = await response;
    expect(refusal.status(), "narrowed prompt").toBe(403);
    expect(Id.safeParse((await refusal.json()).error?.denialId).success, "private refusal receipt").toBe(
      true,
    );
    await expect(notice(page)).toBeVisible({ timeout });
    await expect.poll(() => waiting, { timeout }).toBeGreaterThan(0);
    delayed = false;
    deliver.resolve();
    await Promise.all(
      [page, background].map(async (tab) => {
        await expect(notice(tab)).toHaveCount(1, { timeout });
        await expect(notice(tab)).toBeVisible();
        await retained(tab);
      }),
    );
    await expect(notice(peer)).toHaveCount(0);
    await composer(page).press("Enter");
    await page
      .getByTestId("composer-form")
      .evaluate((element) => (element as HTMLFormElement).requestSubmit());
    const current = await page.request.get(`${API_URL}${session}`, { headers: { origin: BASE_URL } });
    expect(current.status()).toBe(200);
    const detail = WorkSessionDetail.parse(await current.json());
    expect(detail.viewerCan?.includes(G.PROMPT)).toBe(false);
    expect(detail.prompts).toHaveLength(0);
    expect(sent).toBe(1);

    await background.reload();
    await idle(background);
    await expect(notice(background)).toHaveCount(0);
    await assign("collaborator", 1);
    await expect(send(page)).toBeEnabled({ timeout });
    expect((await composer(page).inputValue()) === draft, "draft survives rights refresh").toBe(true);
    await rule(reader, G.VIEW, "deny");
    for (const tab of [page, background]) {
      await expect(tab.getByTestId("session-access-lost")).toBeVisible({ timeout });
      await expect(composer(tab)).toHaveCount(0);
    }
    const hidden = await background.request.get(`${API_URL}${session}`, { headers: { origin: BASE_URL } });
    expect(hidden.status(), "read removed").toBe(404);
    expect((await hidden.json()).error?.denialId === undefined).toBe(true);
    await idle(peer);
    await expect(notice(peer)).toHaveCount(0);
    await expect(notice(background)).toHaveCount(0);
    expect(sent).toBe(1);
  } finally {
    deliver.resolve();
    resume.resolve();
    try {
      await Promise.all([requester?.context.close(), manager?.context.close()]);
    } finally {
      try {
        if (session) await admin.post(`${session}/archive`, { data: {} });
        for (const id of rules.reverse())
          expect((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true);
        if (team) await removeTeamProject(admin, team);
      } finally {
        try {
          await device?.stop();
        } finally {
          await admin.dispose();
        }
      }
    }
  }
});
