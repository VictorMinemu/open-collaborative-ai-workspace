import { expect, type Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSession, WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { apiAs, BASE_URL, ensureMember, openAs, SAM, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  hideDetails,
  inDetails,
  onPhone,
  openPhonePanel,
  sessionHeader,
  showDetails,
} from "../support/session-controls";
import { startFakeDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject } from "../support/work-zone-projects";
import { ADMIN, API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });
const timeout = 20_000;
const header = (page: Page) => page.getByTestId("session-header");
const viewers = (page: Page) => header(page).getByTestId("session-viewers");
const button = (page: Page, name: string) => sessionHeader(page).getByRole("button", { name, exact: true });
const offers = (page: Page, name: "Follow" | "Unfollow") =>
  inDetails(page, () => expect(button(page, name)).toBeEnabled({ timeout }));
const idle = (page: Page) =>
  expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });

async function see(page: Page, userId: string, label: string) {
  const avatar = viewers(page).getByTestId("presence-avatar");
  await expect(avatar).toHaveCount(1, { timeout });
  await expect
    .poll(async () => Number((await avatar.getAttribute("data-user-id")) === userId), { timeout })
    .toBe(1);
  await expect(avatar.getByTestId("presence-dot")).toHaveAccessibleName(label, { timeout });
  await expect
    .poll(async () => Number((await avatar.getAttribute("title"))?.endsWith(label)), { timeout })
    .toBe(1);
}

// Headless tabs stay visible. Drive the same visibility event as an OS tab switch.
async function hidden(page: Page, value: boolean) {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
}

async function layout(page: Page) {
  const mobile = page.viewportSize()!.width < 768;
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect
      .poll(() => page.evaluate(() => Number(document.documentElement.classList.contains("dark"))))
      .toBe(Number(colorScheme === "dark"));
    for (const size of [100, 125]) {
      await page.evaluate((percent) => {
        document.documentElement.style.fontSize = `${percent}%`;
      }, size);
      const overflow = await header(page).evaluate((el) =>
        Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth),
      );
      expect(overflow).toBeLessThanOrEqual(1);
      for (const name of mobile ? ["Session actions"] : ["Unfollow", "Queue", "Changes", "Session actions"]) {
        const box = await button(page, name).boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(mobile ? 44 : 24);
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(mobile ? 44 : 24);
        expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
      }
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
  });
}

test("five labels remain accessible across focus, sleep and permission changes", async ({
  browser,
}, info) => {
  test.setTimeout(200_000);
  const tag = `${info.project.name}-${Date.now().toString(36)}`;
  const admin = await apiAs(ADMIN);
  const cleanup: (() => Promise<unknown>)[] = [() => admin.dispose()];
  try {
    const owner = await userIdOf(admin);
    const reader = await ensureMember(admin, SAM, "developer");
    const device = await startFakeDevice(admin, {
      name: `Presence ${tag}`,
      projectName: `presence-${tag}`,
      env: { OCW_RUNTIME_FAKE_DELAY_MS: "350" },
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const team = await createTeamProject(admin, { name: `Presence ${tag}`, members: [{ userId: reader }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    const rule = async (subjectId: string, permission: string, effect: "allow" | "deny" = "allow") => {
      const result = await admin.post("/api/v1/permission-rules", {
        data: { effect, permission, subjectKind: "user", subjectId, scopeUnitId: team.unitId },
      });
      expect(result.status()).toBe(200);
      const id = Id.parse((await result.json()).id);
      cleanup.push(async () =>
        expect((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true),
      );
    };
    await rule(owner, G.FULL_CONTROL);
    await rule(reader, G.DIFF_VIEW);
    const created = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        visibility: { kind: "project" },
      },
    });
    expect(created.status()).toBe(200);
    const id = WorkSession.parse(await created.json()).id;
    const path = `/api/v1/work-sessions/${id}`;
    const url = `${BASE_URL}/work-zone/${id}`;
    cleanup.push(async () => expect((await admin.post(`${path}/archive`, { data: {} })).ok()).toBe(true));
    const manager = await openAs(browser, ADMIN, info.project.name);
    cleanup.push(() => manager.context.close());
    const peer = manager.page;
    await peer.goto(url);
    await idle(peer);
    const actor = await openAs(browser, SAM, info.project.name);
    cleanup.push(() => actor.context.close());
    const page = actor.page;
    const background = await actor.context.newPage();
    for (const tab of [background, page]) {
      await tab.goto(url);
      await idle(tab);
      await offers(tab, "Follow");
    }
    await hidden(background, true);
    await page.bringToFront();
    await see(peer, reader, "Active");
    await showDetails(page);
    await button(page, "Follow").press("Enter");
    await offers(page, "Unfollow");
    await offers(background, "Unfollow");
    await see(peer, reader, "Following");
    await page.reload();
    await idle(page);
    await offers(page, "Unfollow");
    await layout(page);
    const composer = page.getByTestId("composer");
    await composer.fill("Pending review");
    await see(peer, reader, "Typing");
    await composer.blur();
    await see(peer, reader, "Following");
    if (onPhone(page)) await openPhonePanel(page, "changes");
    else await button(page, "Changes").click();
    await expect(page.getByTestId("changes-panel")).toBeVisible({ timeout });
    await see(peer, reader, "Viewing diff");
    if (info.project.name === "mobile")
      await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    else await button(page, "Changes").click();
    await see(peer, reader, "Following");
    await hidden(page, true);
    await see(peer, reader, "Away");
    await hidden(page, false);
    await see(peer, reader, "Following");
    await actor.context.setOffline(true);
    await expect(viewers(peer).getByTestId("presence-avatar")).toHaveCount(0, { timeout });
    await actor.context.setOffline(false);
    await see(peer, reader, "Following");
    await peer.bringToFront();
    await peer.getByTestId("composer").fill("Review the sample project");
    await peer.getByTestId("send-prompt").click();
    await see(page, owner, "Controlling");
    await idle(peer);
    await see(page, owner, "Active");
    const assign = await admin.put(`${path}/participants/${reader}/template`, {
      data: { template: "viewer", expectedRevision: 0 },
    });
    expect(assign.status()).toBe(200);
    await expect(page.getByTestId("send-prompt")).toBeDisabled({ timeout });
    await device.shutdown();
    const detail = async () => {
      const res = await page.request.get(`${API_URL}${path}`, { headers: { origin: BASE_URL } });
      expect(res.status()).toBe(200);
      return WorkSessionDetail.parse(await res.json());
    };
    await expect.poll(async () => Number((await detail()).session.deviceOnline), { timeout }).toBe(0);
    expect((await detail()).viewerCan?.includes(G.PROMPT)).toBe(false);
    await page.bringToFront();
    await showDetails(page);
    await button(page, "Unfollow").press("Enter");
    await expect(button(page, "Follow")).toBeEnabled({ timeout });
    await see(peer, reader, "Active");
    expect((await detail()).following).toBe(false);
    await button(page, "Follow").press("Enter");
    await see(peer, reader, "Following");
    await hideDetails(page);
    expect((await detail()).following).toBe(true);
    await rule(reader, G.VIEW, "deny");
    for (const tab of [background, page]) {
      await expect(tab.getByTestId("session-access-lost")).toBeVisible({ timeout });
      await expect(header(tab)).toHaveCount(0);
    }
    await expect(viewers(peer).getByTestId("presence-avatar")).toHaveCount(0, { timeout });
  } finally {
    let failures = 0;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failures++;
      });
    expect.soft(failures).toBe(0);
  }
});
