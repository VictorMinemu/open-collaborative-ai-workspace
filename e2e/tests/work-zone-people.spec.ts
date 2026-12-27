import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSession, WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { inDetails, onPhone, openPhonePanel, sessionActions, showDetails } from "../support/session-controls";
import { startFakeDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject } from "../support/work-zone-projects";
import { ADMIN, API_URL, shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 20_000;
const people = (page: Page) => page.getByTestId("session-panel");
const trigger = (page: Page) => page.getByTestId("session-people-button");
const follow = (page: Page, name: "Follow" | "Unfollow") =>
  people(page).getByRole("button", { name, exact: true });
const idle = (page: Page) =>
  expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout });

async function openPeople(page: Page) {
  await showDetails(page);
  await trigger(page).press("Enter");
  await expect(people(page)).toHaveAttribute("data-panel", "people", { timeout });
  await expect(people(page).getByTestId("people-heading")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(people(page).getByRole("button", { name: "Close panel" })).toBeFocused();
}

async function closePeople(page: Page) {
  await people(page).getByRole("button", { name: "Close panel" }).press("Escape");
  await expect(people(page)).toHaveCount(0);
  await expect(onPhone(page) ? sessionActions(page) : trigger(page)).toBeFocused();
}

// A phone sheet hides the page from assistive technology. Its header must still
// receive the same activity so closing the sheet never reveals a different state.
async function see(page: Page, id: string, name: string, label: string) {
  const avatar = page.getByTestId("session-viewers").getByTestId("presence-avatar");
  const row = people(page).locator(`[data-testid="session-person"][data-user-id="${id}"]`);
  await expect(row).toHaveCount(1, { timeout });
  await expect(row).toContainText(name, { timeout });
  await expect(row.getByTestId("session-person-state")).toHaveText(label, { timeout });
  await expect(avatar).toHaveCount(1);
  await expect(avatar).toHaveAttribute("data-user-id", id);
  await expect(avatar).toHaveAttribute("title", `${name} · ${label}`);
  await expect(avatar.getByTestId("presence-dot")).toHaveAttribute("aria-label", label);
}

// Headless pages remain visible behind another window.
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

async function review(page: Page) {
  const viewport = page.viewportSize()!;
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(colorScheme === "dark");
    await expectNoSeriousA11y(page, '[data-testid="session-panel"]', { requireAxe: true });
    await shot(page, `wz-people-${viewport.width}-${colorScheme}`);
  }
  await page.setViewportSize({ width: 320, height: viewport.height });
  if (viewport.width >= 1280) await expect(people(page).getByTestId("people-heading")).toBeFocused();
  const size = await page.evaluate(() => {
    const old = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = "200%";
    return old;
  });
  await expectNoSidewaysScroll(page);
  await expectTouchTargets(page, people(page));
  await expect(follow(page, "Follow")).toBeInViewport({ ratio: 1 });
  expect(await people(page).evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(
    1,
  );
  await page.evaluate((value) => {
    document.documentElement.style.fontSize = value;
  }, size);
  await page.setViewportSize(viewport);
}

test("one roster across two windows follows activity, revocation and re-entry", async ({ browser }, info) => {
  test.setTimeout(210_000);
  const tag = randomUUID().slice(0, 8);
  const member = { name: "Casey Reader", email: `roster-${tag}@ocw.test`, password: randomUUID() };
  const admin = await apiAs(ADMIN);
  const cleanup: (() => Promise<unknown>)[] = [() => admin.dispose()];
  try {
    const owner = await userIdOf(admin);
    const reader = await ensureMember(admin, member, "developer");
    const device = await startFakeDevice(admin, {
      name: `Roster ${tag}`,
      projectName: `roster-${tag}`,
      env: { OCW_RUNTIME_FAKE_DELAY_MS: "650" },
    });
    cleanup.push(() => device.stop({ requireRevoke: true }));
    const team = await createTeamProject(admin, { name: `Roster ${tag}`, members: [{ userId: reader }] });
    cleanup.push(() => removeTeamProject(admin, team));
    await linkRepo(admin, team.unitId, device.projectId);
    async function rule(subjectId: string, permission: string, effect: "allow" | "deny" = "allow") {
      const result = await admin.post("/api/v1/permission-rules", {
        data: { effect, permission, subjectKind: "user", subjectId, scopeUnitId: team.unitId },
      });
      expect(result.status()).toBe(200);
      const key = Id.parse((await result.json()).id);
      let removed = false;
      const remove = async () => {
        if (!removed) {
          expect((await admin.delete(`/api/v1/permission-rules/${key}`)).ok()).toBe(true);
          removed = true;
        }
      };
      cleanup.push(remove);
      return remove;
    }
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
    await openPeople(peer);
    await expect(people(peer)).toContainText("No one else is here");
    const actor = await openAs(browser, member, info.project.name);
    cleanup.push(() => actor.context.close());
    const page = actor.page;
    const background = await actor.context.newPage();
    for (const tab of [background, page]) {
      await tab.goto(url);
      await idle(tab);
      await inDetails(tab, () => expect(trigger(tab)).toBeVisible());
    }
    await hidden(background, true);
    await page.bringToFront();
    await see(peer, reader, member.name, "Active");
    await openPeople(page);
    await expect(people(page)).toContainText("You");
    await expect(people(page)).toContainText("Owner");
    // Lose one request, then recover through the existing authoritative read.
    const held = Promise.withResolvers<void>();
    await page.route(
      `**${path}/follow`,
      async (route) => {
        await held.promise;
        await route.abort("failed");
      },
      { times: 1 },
    );
    try {
      await follow(page, "Follow").press("Enter");
      await expect(follow(page, "Follow")).toBeDisabled();
    } finally {
      held.resolve();
    }
    await expect(people(page)).toContainText("Check the follow setting", { timeout });
    await expect(follow(page, "Follow")).toBeEnabled();
    await follow(page, "Follow").press("Enter");
    await expect(follow(page, "Unfollow")).toBeEnabled({ timeout });
    await inDetails(background, () =>
      expect(background.getByRole("button", { name: "Unfollow", exact: true })).toBeEnabled({ timeout }),
    );
    await see(peer, reader, member.name, "Following");
    await closePeople(page);
    await page.getByTestId("composer").fill("Draft review");
    await see(peer, reader, member.name, "Typing");
    await see(peer, reader, member.name, "Following");
    if (onPhone(page)) await openPhonePanel(page, "changes");
    else
      await page.getByTestId("session-header").getByRole("button", { name: "Changes", exact: true }).click();
    await expect(page.getByTestId("changes-panel")).toBeVisible({ timeout });
    await see(peer, reader, member.name, "Viewing diff");
    await people(page).getByRole("button", { name: "Close panel" }).click();
    await see(peer, reader, member.name, "Following");
    await hidden(page, true);
    await see(peer, reader, member.name, "Away");
    await hidden(page, false);
    await see(peer, reader, member.name, "Following");
    await peer.bringToFront();
    await review(peer);
    await closePeople(peer);
    await page.bringToFront();
    if (onPhone(page)) await openPhonePanel(page, "people");
    else await trigger(page).click();
    await expect(people(page)).toHaveAttribute("data-panel", "people");
    await peer.bringToFront();
    await peer.getByTestId("composer").fill("Review project changes");
    await peer.getByTestId("send-prompt").click();
    await see(page, owner, ADMIN.name, "Controlling");
    await idle(peer);
    await see(page, owner, ADMIN.name, "Active");

    const assign = await admin.put(`${path}/participants/${reader}/template`, {
      data: { template: "viewer", expectedRevision: 0 },
    });
    expect(assign.status()).toBe(200);
    await page.bringToFront();
    await expect(page.getByTestId("send-prompt")).toBeDisabled({ timeout });
    await follow(page, "Unfollow").press("Enter");
    await expect(follow(page, "Follow")).toBeEnabled({ timeout });
    const detail = await page.request.get(`${API_URL}${path}`, { headers: { origin: BASE_URL } });
    expect(detail.status()).toBe(200);
    const current = WorkSessionDetail.parse(await detail.json());
    expect(current.following).toBe(false);
    for (const permission of [G.PROMPT, G.APPROVE, "work_session.visibility"] as const)
      expect(current.viewerCan?.includes(permission)).toBe(false);
    await actor.context.setOffline(true);
    await expect(people(page)).toContainText("Reconnecting", { timeout });
    await expect(people(page).getByTestId("session-person")).toHaveCount(0);
    await actor.context.setOffline(false);
    await expect(follow(page, "Follow")).toBeEnabled({ timeout });
    await follow(page, "Follow").press("Enter");
    await expect(follow(page, "Unfollow")).toBeEnabled({ timeout });
    await expect(page.getByTestId("send-prompt")).toBeDisabled();
    const restore = await rule(reader, G.VIEW, "deny");
    for (const tab of [background, page]) {
      await expect(tab.getByTestId("session-access-lost")).toBeVisible({ timeout });
      await expect(people(tab)).toHaveCount(0);
      await expect(trigger(tab)).toHaveCount(0);
    }
    await expect(peer.getByTestId("session-viewers").getByTestId("presence-avatar")).toHaveCount(0, {
      timeout,
    });
    await restore();
    await page.goto(url);
    await idle(page);
    await openPeople(page);
    await expect(people(page)).toContainText("You", { timeout });
    await expect(page.getByTestId("send-prompt")).toBeDisabled({ timeout });
    await closePeople(page);
  } finally {
    let failures = 0;
    for (const step of cleanup.reverse())
      await step().catch(() => {
        failures++;
      });
    expect.soft(failures).toBe(0);
  }
});
