import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSessionVisibilityView } from "../../packages/contracts/src/work-session";
import { contrastOf, expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { test } from "../support/keys-test";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { finishedBodies } from "../support/responses";
import {
  hideDetails,
  inDetails,
  onPhone,
  sessionActions,
  sessionHeader,
  showDetails,
} from "../support/session-controls";
import { unfoldWorkZone } from "../support/sidebar";
import { grantSessionAction } from "../support/work-zone-actions";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import {
  authorizeProjectLaunch,
  createTeamProject,
  linkRepo,
  removeTeamProject,
  setAudience,
  shareDevice,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, API_URL, shot } from "./env";

/**
 * Who can see a Work Zone session, from its header (Phase 07.9-10, UI-SPEC Surface 1, D-04, D-07, D-11, D-12, R7), on
 * the real stack with a real fake-runtime device:
 * - the tracer: the owner narrows a session to Only me from the chip; a second person loses it live with the
 *   visibility words and its row leaves their list; Undo gives it back in one request;
 * - the whole panel: the team and people pickers (inactive entries), See all, read-only, a personal project, the
 *   device owner's line, a creator who left the project, the keyboard rule, the bottom sheet;
 * - layout and accessibility at 1440 and 390 in both themes, with the review screenshots this plan owns.
 * The API decides everything; the web only shows its answers.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

const LEO: Actor = { name: "Leo Park", email: "leo@ocw.test", password: "leo-e2e-password-123" };
const PIA: Actor = { name: "Pia Gómez", email: "pia@ocw.test", password: "pia-e2e-password-123" };

const ADMIN_FIRST = ADMIN.name.split(" ")[0] ?? ADMIN.name;

/** One run's people, places and leftovers; `cleanup` undoes them in reverse. */
class Fixture {
  readonly api: APIRequestContext;
  readonly sessions: string[] = [];
  readonly projects: TeamProject[] = [];
  readonly units: string[] = [];
  readonly devices: FakeDeviceHandle[] = [];
  readonly contexts: BrowserContext[] = [];

  constructor(api: APIRequestContext) {
    this.api = api;
  }

  async post<T>(path: string, data: unknown, as: APIRequestContext = this.api): Promise<T> {
    const r = await as.post(path, { data });
    expect(r.ok(), "Fixture creation succeeded").toBe(true);
    return (await r.json()) as T;
  }

  async del(path: string): Promise<void> {
    const r = await this.api.delete(path);
    expect(r.ok(), "Fixture cleanup succeeded").toBe(true);
  }

  async unit(kind: "department" | "team", name: string, parentId: string | null): Promise<string> {
    const u = await this.post<{ id: string }>("/api/v1/units", { kind, name, parentId });
    this.units.push(u.id);
    return u.id;
  }

  async device(name: string, projectName: string): Promise<FakeDeviceHandle> {
    const d = await startFakeDevice(this.api, { name, projectName });
    this.devices.push(d);
    return d;
  }

  async session(projectId: string, title: string, as: APIRequestContext = this.api): Promise<string> {
    const s = await this.post<{ id: string }>(
      "/api/v1/work-sessions",
      { projectId, runtime: "claude-code", permissionMode: "plan", title },
      as,
    );
    this.sessions.push(s.id);
    return s.id;
  }

  async cleanup(): Promise<void> {
    for (const c of this.contexts) await c.close().catch(() => undefined);
    for (const id of this.sessions) {
      await this.api.post(`/api/v1/work-sessions/${id}/archive`, { data: {} }).catch(() => undefined);
    }
    for (const p of this.projects) await removeTeamProject(this.api, p).catch(() => undefined);
    for (const id of [...this.units].reverse())
      await this.api.delete(`/api/v1/units/${id}`).catch(() => undefined);
    const stopped = await Promise.allSettled(
      this.devices.map((device) => device.stop({ requireRevoke: true })),
    );
    await this.api.dispose();
    expect
      .soft(
        stopped.every((result) => result.status === "fulfilled"),
        "All signed devices revoked",
      )
      .toBe(true);
  }
}

const isVisibilityPut = (sessionId: string) => (r: Request) =>
  r.method() === "PUT" && r.url().includes(`/api/v1/work-sessions/${sessionId}/visibility`);

/** Counts the visibility PUTs the page sends for `sessionId` from now on. */
function countPuts(page: Page, sessionId: string): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (isVisibilityPut(sessionId)(r)) n += 1;
  });
  return () => n;
}

const chip = (page: Page) => sessionHeader(page).getByTestId("visibility-chip");
const panel = (page: Page) => page.getByTestId("visibility-panel");

/** Opens the chip's popover (≥ 640) or sheet (< 640) and waits for the API's answer. */
async function openPanel(page: Page): Promise<Locator> {
  await showDetails(page);
  await chip(page).click();
  const p = panel(page);
  await expect(p).toBeVisible();
  await expect(p).not.toHaveAttribute("data-loading", "true");
  return p;
}

async function closePanel(page: Page): Promise<void> {
  // In the people picker the first Escape closes the names still offered, the next one the panel: leave the field first.
  if ((await page.getByTestId("people-input").count()) > 0)
    await panel(page).locator("[data-visibility-title]").focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
}

/** What the chip says. A phone keeps it in the session's sheet, so an open panel gives way and comes back. */
async function chipSays(page: Page, says: { kind?: string; label?: string; name?: string }): Promise<void> {
  const reopen = onPhone(page) && (await panel(page).isVisible());
  if (reopen) await closePanel(page);
  await inDetails(page, async () => {
    if (says.kind) await expect(chip(page)).toHaveAttribute("data-kind", says.kind);
    if (says.label) await expect(chip(page).getByTestId("visibility-chip-label")).toHaveText(says.label);
    if (says.name) await expect(chip(page)).toHaveAccessibleName(says.name);
  });
  if (reopen) await openPanel(page);
}

/** The session rows of the signed-in person's sidebar (opened from the menu on a phone). */
async function sidebarRow(page: Page, mobile: boolean, title: string): Promise<Locator> {
  if (mobile) {
    const list = page.getByTestId("session-list");
    if (!(await list.isVisible())) await page.getByTestId("mobile-nav-trigger").click();
  }
  await unfoldWorkZone(page);
  return page
    .getByTestId("session-list")
    .getByTestId("session-row")
    .filter({ has: page.getByTestId("row-title").getByText(title, { exact: true }) });
}

async function closeMobileNav(page: Page, mobile: boolean): Promise<void> {
  if (!mobile) return;
  if (await page.getByTestId("session-list").isVisible()) {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-list")).toBeHidden();
  }
}

/** The chip is a row of the session's sheet below 768: at least 44 × 44 by itself. */
async function expectChipHitArea(page: Page): Promise<void> {
  const box = await chip(page).boundingBox();
  expect(box?.height ?? 0, "the chip's height").toBeGreaterThanOrEqual(44);
  expect(box?.width ?? 0, "the chip's width").toBeGreaterThanOrEqual(44);
}

/** No focus ring left over from a keyboard close in a review screenshot. */
async function blur(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** axe on `selector` in light and dark (serious and critical fail). */
async function axeBothThemes(page: Page, selector: string): Promise<void> {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await expectNoSeriousA11y(page, selector, { requireAxe: true });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expectNoSeriousA11y(page, selector, { requireAxe: true });
  await page.emulateMedia({ colorScheme: "light" });
}

/** A screenshot that must keep the toast in view (captureReview waits toasts out). */
async function captureWithToast(page: Page, name: string): Promise<void> {
  if (!process.env.OCW_E2E_SCREENSHOT_DIR) return;
  await page.emulateMedia({ colorScheme: "light" });
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

test("narrow from the header: Only me takes the session from Leo live, Undo gives it back", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36)}`;
  const f = new Fixture(await apiAs(ADMIN));
  try {
    const leoId = await ensureMember(f.api, LEO, "developer");
    const project = await createTeamProject(f.api, { name: `Portal ${run}`, members: [{ userId: leoId }] });
    f.projects.push(project);
    const device = await f.device(`E2E Vis ${run}`, `vis-web-${tag}`);
    await linkRepo(f.api, project.unitId, device.projectId);
    const title = `Fix the login redirect ${run}`;
    const sessionId = await f.session(device.projectId, title);

    const ana = await openAs(browser, ADMIN, info.project.name);
    const leo = await openAs(browser, LEO, info.project.name);
    f.contexts.push(ana.context, leo.context);
    await leo.page.goto(`${BASE_URL}/work-zone/${sessionId}`);
    await expect(leo.page.getByTestId("session-title")).toHaveText(title);
    await expect(await sidebarRow(leo.page, mobile, title)).toHaveCount(1);
    await closeMobileNav(leo.page, mobile);

    await ana.page.goto(`${BASE_URL}/work-zone/${sessionId}`);
    await expect(ana.page.getByTestId("session-title")).toHaveText(title);
    // The chip reads the session's own summary: Project, the default.
    await chipSays(ana.page, {
      kind: "project",
      label: "Project",
      name: `Visible to Everyone in Portal ${run}. Change who can see this session`,
    });
    await showDetails(ana.page);
    // The project segment of the breadcrumb opens the team project.
    await expect(ana.page.getByTestId("session-project-link")).toHaveAttribute(
      "href",
      `/work-zone/projects/${project.unitId}`,
    );
    if (mobile) {
      await expectChipHitArea(ana.page);
    }
    await captureReview(ana.page, `session-chip-default-${tag}`);

    const p = await openPanel(ana.page);
    await expect(p).toHaveAttribute("data-editable", "true");
    await expect(ana.page.getByTestId("who-can-see")).toHaveAttribute("data-count", "2");
    await expect(ana.page.getByTestId("who-can-see")).toContainText("2 people can see this");
    await expect(ana.page.getByTestId("who-can-see-always")).toHaveText("Admins can always see it.");
    if (mobile) {
      await expect(ana.page.getByTestId("visibility-sheet")).toBeVisible();
      await axeBothThemes(ana.page, '[data-testid="visibility-sheet"]');
      await expectTouchTargets(ana.page, '[data-testid="visibility-sheet"]');
      for (const kind of ["owner", "project", "teams", "people"]) {
        const box = await ana.page.getByTestId(`visibility-option-${kind}`).boundingBox();
        expect(box?.height ?? 0, `${kind} row height`).toBeGreaterThanOrEqual(56);
      }
      await expectNoSidewaysScroll(ana.page, "visibility sheet");
      await captureReview(ana.page, "visibility-sheet-390");
    } else {
      await axeBothThemes(ana.page, '[data-testid="visibility-panel"]');
      await captureReview(ana.page, "visibility-panel-1440");
    }
    expect(await unnamedControls(ana.page)).toEqual([]);

    // ---- Only me applies at once; Leo loses the live view within 2 s, with the visibility words
    const put = ana.page.waitForResponse((r) => isVisibilityPut(sessionId)(r.request()));
    await ana.page.getByTestId("visibility-option-owner").click();
    const answered = Date.now();
    expect((await put).status()).toBe(200);
    await expect(leo.page.getByTestId("session-access-lost")).toBeVisible({ timeout: 2_000 });
    expect(Date.now() - answered).toBeLessThan(2_500);
    await expect(leo.page.getByTestId("session-access-lost")).toHaveAttribute("data-cause", "visibility");
    await expect(leo.page.getByText("You can no longer see this session")).toBeVisible();
    await expect(
      leo.page.getByText(`Who can see it changed. Ask ${ADMIN.name} if you need it back.`),
    ).toBeVisible();
    await expect(leo.page.getByRole("link", { name: "Back to Work Zone" })).toBeVisible();

    // (on a phone the chip is under the open sheet: it is read again at the end)
    if (!mobile) await chipSays(ana.page, { kind: "owner", label: "Only me" });
    await expect(ana.page.getByTestId("who-can-see")).toContainText("Only you can see this");
    const toast = ana.page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "can't see this session anymore." });
    await expect(toast).toContainText(`${LEO.name} can't see this session anymore.`);
    await expect(toast.getByRole("button", { name: "Undo" })).toBeVisible();
    if (!mobile) await captureWithToast(ana.page, "visibility-undo-toast-1440");

    // Nothing about the session reaches Leo any more: his list drops it, and a reload brings no trace of it.
    await expect(await sidebarRow(leo.page, mobile, title)).toHaveCount(0);
    await closeMobileNav(leo.page, mobile);
    if (mobile) {
      await expectNoSidewaysScroll(leo.page, "access lost");
      await blur(leo.page);
      await captureReview(leo.page, "session-access-lost-390");
    }

    // ---- Undo re-widens in one request; Leo's list has it again and his lost view offers to open it
    // The action lives outside the audience dialog. Leave the sheet by keyboard
    // and check that the same Undo still works after the panel unmounts.
    await closePanel(ana.page);
    const action = toast.getByRole("button", { name: "Undo", exact: true });
    await expect(action).toBeVisible({ timeout: 3_000 });
    await action.focus({ timeout: 3_000 });
    await expect(action).toBeFocused();
    const count = countPuts(ana.page, sessionId);
    const [review, undo] = await Promise.all([
      ana.page.waitForResponse(
        (r) => r.request().method() === "GET" && r.url().endsWith(`/work-sessions/${sessionId}/visibility`),
        { timeout: 8_000 },
      ),
      ana.page.waitForResponse((r) => isVisibilityPut(sessionId)(r.request()), { timeout: 8_000 }),
      ana.page.keyboard.press("Enter"),
    ]);
    expect(review.status()).toBe(200);
    expect(undo.status()).toBe(200);
    expect(count()).toBe(1);
    if (mobile) await expect(sessionActions(ana.page)).toBeFocused();
    else
      await expect
        .poll(() =>
          ana.page.evaluate(
            () =>
              !!document.activeElement?.matches('[data-visibility-title], [data-testid="visibility-chip"]'),
          ),
        )
        .toBe(true);
    await chipSays(ana.page, { kind: "project" });
    await expect(leo.page.getByTestId("session-reopen")).toBeVisible({ timeout: 5_000 });
    await expect(await sidebarRow(leo.page, mobile, title)).toHaveCount(1);
    await closeMobileNav(leo.page, mobile);
    await leo.page.getByTestId("session-reopen").click();
    await expect(leo.page.getByTestId("session-title")).toHaveText(title);

    // Only me again, then Leo reloads: no response the page reads carries the session's title.
    await setAudience(f.api, sessionId, { kind: "owner" });
    const bodies = finishedBodies(leo.page, (r) => r.url().includes("/api/v1/"));
    await leo.page.goto(`${BASE_URL}/work-zone`);
    await leo.page.waitForLoadState("networkidle");
    for (const body of await bodies()) expect(body).not.toContain(title);

    if ((await panel(ana.page).count()) > 0) await closePanel(ana.page);
    await chipSays(ana.page, { kind: "owner" });
    await blur(ana.page);
    await showDetails(ana.page);
    await captureReview(ana.page, `session-chip-${tag}`);
    if (mobile) await expectChipHitArea(ana.page);
    await hideDetails(ana.page);
  } finally {
    await f.cleanup();
  }
});

test("the whole panel: teams, people, inactive entries, See all, read-only, personal, device owner, creator who left", async ({
  browser,
}, info) => {
  test.setTimeout(420_000);
  const mobile = info.project.name === "mobile";
  const tag = mobile ? "390" : "1440";
  const run = `${tag}-${Date.now().toString(36)}`;
  const f = new Fixture(await apiAs(ADMIN));
  try {
    const leoId = await ensureMember(f.api, LEO, "developer");
    const piaId = await ensureMember(f.api, PIA, "developer");
    // ---- Eng › {Web (Pia), Ops, Legacy} and the team project Portal (Leo) with the three teams assigned
    const eng = await f.unit("department", `Eng ${run}`, null);
    const web = await f.unit("team", `Web ${run}`, eng);
    const ops = await f.unit("team", `Ops ${run}`, eng);
    const legacy = await f.unit("team", `Legacy ${run}`, eng);
    await f.post(`/api/v1/units/${web}/members`, { userId: piaId, role: "member" });
    const portalName = `Portal ${run}`;
    const project = await createTeamProject(f.api, {
      name: portalName,
      parentName: `Eng ${run}`,
      // Pia reaches the project only through Web, so "Through Web" is why she sees a session shared with Web.
      members: [{ userId: leoId }],
    });
    f.projects.push(project);
    for (const t of [web, ops, legacy])
      await f.post(`/api/v1/work-projects/${project.unitId}/teams`, { unitId: t });
    const device = await f.device(`E2E Panel ${run}`, `panel-web-${tag}`);
    await linkRepo(f.api, project.unitId, device.projectId);
    const scratch = await f.device(`E2E Scratch ${run}`, `scratch-${tag}`);

    const T = {
      teams: `Shared with two teams ${run}`,
      plain: `Default session ${run}`,
      mine: `Only mine ${run}`,
      personal: `Personal scratch ${run}`,
    };
    const teamsId = await f.session(device.projectId, T.teams);
    const plainId = await f.session(device.projectId, T.plain);
    const mineId = await f.session(device.projectId, T.mine);
    const personalId = await f.session(scratch.projectId, T.personal);
    await setAudience(f.api, teamsId, { kind: "teams", teamIds: [web, legacy] });
    await setAudience(f.api, mineId, { kind: "owner" });
    // Legacy leaves the project: it stays stored on the session but grants nothing (§1.5).
    await f.del(`/api/v1/work-projects/${project.unitId}/teams/${legacy}`);

    const ana = await openAs(browser, ADMIN, info.project.name);
    f.contexts.push(ana.context);
    const page = ana.page;

    // ---- sidebar markers: none on the default, a lock on Only me, people on the teams session (Surface 2)
    await page.goto(`${BASE_URL}/work-zone/${plainId}`);
    await expect(page.getByTestId("session-title")).toHaveText(T.plain);
    const rowOf = async (title: string) => sidebarRow(page, mobile, title);
    await expect((await rowOf(T.plain)).getByTestId("visibility-marker")).toHaveCount(0);
    await expect((await rowOf(T.mine)).getByTestId("visibility-marker")).toHaveAttribute("data-kind", "lock");
    await expect((await rowOf(T.teams)).getByTestId("visibility-marker")).toHaveAttribute(
      "data-kind",
      "users",
    );
    await captureReview(page, `sidebar-markers-${tag}`);
    await closeMobileNav(page, mobile);

    // ---- keyboard (desktop): arrowing across choices saves only where focus rests 400 ms; Escape back to the chip
    if (!mobile) {
      const puts = countPuts(page, plainId);
      await chip(page).focus();
      await page.keyboard.press("Enter");
      await expect(panel(page)).toBeVisible();
      const projectRadio = page.getByTestId("visibility-option-project").locator('input[type="radio"]');
      await expect(projectRadio).toBeFocused();
      await page.keyboard.press("ArrowUp"); // Only me, passed over
      await page.waitForTimeout(150);
      await page.keyboard.press("ArrowDown"); // Project
      await page.waitForTimeout(150);
      await page.keyboard.press("ArrowDown"); // Teams: opens its picker, saves nothing
      await expect(page.getByTestId("team-picker")).toBeVisible();
      await page.waitForTimeout(900);
      expect(puts(), "no save while arrowing").toBe(0);
      await page.keyboard.press("Escape");
      await expect(panel(page)).toHaveCount(0);
      await expect(chip(page)).toBeFocused();
      await expect(chip(page)).toHaveAttribute("data-kind", "project");
      expect(puts()).toBe(0);
    }

    // ---- the teams session: Web checked, Ops not, Legacy inactive; checking Ops applies at once and drops Legacy
    await page.goto(`${BASE_URL}/work-zone/${teamsId}`);
    await expect(page.getByTestId("session-title")).toHaveText(T.teams);
    await chipSays(page, { label: `Web ${run}` });
    await openPanel(page);
    const picker = page.getByTestId("team-picker");
    await expect(picker).toBeVisible();
    await expect(page.getByTestId(`team-option-${web}`).locator("input")).toBeChecked();
    await expect(page.getByTestId(`team-option-${web}`)).toContainText("1 person");
    await expect(page.getByTestId(`team-option-${ops}`).locator("input")).not.toBeChecked();
    const inactive = picker.getByTestId("visibility-inactive");
    await expect(inactive).toContainText(`Legacy ${run}`);
    await expect(inactive).toContainText(`No longer assigned to ${portalName}`);
    await expect(page.getByTestId("who-can-see")).toContainText("2 people can see this");
    if (!mobile) await captureReview(page, "visibility-teams-1440");
    const checkOps = page.waitForResponse((r) => isVisibilityPut(teamsId)(r.request()));
    await page.getByTestId(`team-option-${ops}`).click();
    expect((await checkOps).status()).toBe(200);
    await expect(picker.getByTestId("visibility-inactive")).toHaveCount(0);
    await chipSays(page, { label: "2 teams" });

    // See all lists everyone with the reason they can see it.
    await page.getByTestId("who-can-see-toggle").click();
    const all = page.getByTestId("who-can-see-all");
    await expect(all).toBeVisible();
    await expect(all.locator(`[data-reason="owner"]`)).toContainText("(you)");
    await expect(all.locator(`[data-user-id="${piaId}"]`)).toContainText(`Through Web ${run}`);
    await expect(all.locator(`[data-user-id="${leoId}"]`)).toHaveCount(0);
    if (!mobile) {
      await axeBothThemes(page, '[data-testid="visibility-panel"]');
      await captureReview(page, "visibility-see-all-1440");
    }

    // ---- People: choosing it saves nothing until the first person is picked
    const puts = countPuts(page, teamsId);
    await page.getByTestId("visibility-option-people").click();
    const people = page.getByTestId("people-picker");
    await expect(people).toBeVisible();
    await expect(people).toContainText("Pick at least one person.");
    await expect(people).toContainText(`${ADMIN.name} (you)`);
    expect(puts()).toBe(0);
    const input = page.getByTestId("people-input");
    await input.fill("zzz");
    // Colleagues outside the project are searched too (ADR-0199).
    await expect(people).toContainText("No one in your organization matches “zzz”.");
    await input.fill("Pi");
    await expect(page.getByTestId(`people-option-${piaId}`)).toBeVisible();
    const pickPia = page.waitForResponse((r) => isVisibilityPut(teamsId)(r.request()));
    await page.getByTestId(`people-option-${piaId}`).click();
    expect((await pickPia).status()).toBe(200);
    await chipSays(page, { label: "2 people" });
    await expect(page.getByTestId(`people-remove-${piaId}`)).toBeVisible();
    await input.fill("Le");
    await expect(page.getByTestId(`people-option-${leoId}`)).toBeVisible();
    if (mobile) {
      await expectTouchTargets(page, '[data-testid="visibility-sheet"]');
      await axeBothThemes(page, '[data-testid="visibility-sheet"]');
      await captureReview(page, "visibility-sheet-people-390");
    } else {
      await captureReview(page, "visibility-people-1440");
    }
    const pickLeo = page.waitForResponse((r) => isVisibilityPut(teamsId)(r.request()));
    await page.getByTestId(`people-option-${leoId}`).click();
    expect((await pickLeo).status()).toBe(200);
    await chipSays(page, { label: "3 people" });
    expect(await unnamedControls(page)).toEqual([]);
    await expectNoSidewaysScroll(page, "people picker");
    await closePanel(page);

    // A person who leaves the project stays listed, greyed, and stops counting (§1.5).
    await f.del(`/api/v1/units/${project.unitId}/members/${leoId}`);
    await page.reload();
    await openPanel(page);
    const left = page.getByTestId("people-picker").getByTestId("visibility-inactive");
    await expect(left).toContainText(LEO.name);
    await expect(left).toContainText(`Left ${portalName}`);
    await chipSays(page, { label: "2 people" });
    await closePanel(page);
    await f.post(`/api/v1/units/${project.unitId}/members`, { userId: leoId, role: "member" });

    // ---- a personal project: Teams disabled, the folder's words
    await page.goto(`${BASE_URL}/work-zone/${personalId}`);
    await expect(page.getByTestId("session-title")).toHaveText(T.personal);
    await expect(page.getByTestId("session-project-link")).toHaveCount(0);
    await openPanel(page);
    const teamsRow = page.getByTestId("visibility-option-teams");
    await expect(teamsRow.locator("input")).toBeDisabled();
    await expect(teamsRow).toContainText("Share the project to add a team");
    await expect(page.getByTestId("visibility-option-project")).toContainText(
      `Everyone who can use scratch-${tag}`,
    );
    if (!mobile) {
      await axeBothThemes(page, '[data-testid="visibility-panel"]');
      await captureReview(page, "visibility-personal-1440");
    }
    await closePanel(page);

    // ---- read-only for Leo (a member, not an editor): the current choice and who may change it, no radios
    const leo = await openAs(browser, LEO, info.project.name);
    f.contexts.push(leo.context);
    await leo.page.goto(`${BASE_URL}/work-zone/${plainId}`);
    await expect(leo.page.getByTestId("session-title")).toHaveText(T.plain);
    await chipSays(leo.page, {
      name: `Visible to Everyone in ${portalName}. See who can see this session`,
    });
    await openPanel(leo.page);
    await expect(panel(leo.page)).toHaveAttribute("data-editable", "false");
    await expect(panel(leo.page).locator('input[type="radio"]')).toHaveCount(0);
    await expect(leo.page.getByTestId("visibility-readonly-note")).toHaveText(
      `Only ${ADMIN.name}, project leads and admins can change this.`,
    );
    if (!mobile) {
      await axeBothThemes(leo.page, '[data-testid="visibility-panel"]');
      await captureReview(leo.page, "visibility-readonly-1440");
    }
    await closePanel(leo.page);

    // ---- the device owner always sees (D-11): Pia's session on the admin's device names him in the footer
    await shareDevice(f.api, device.deviceId, piaId);
    await authorizeProjectLaunch(f.api, device, "claude-code", "plan");
    const piaApi = await apiAs(PIA);
    const piaTitle = `Pia's session ${run}`;
    const piaSession = await f.session(device.projectId, piaTitle, piaApi);
    await piaApi.dispose();
    const pia = await openAs(browser, PIA, info.project.name);
    f.contexts.push(pia.context);
    await pia.page.goto(`${BASE_URL}/work-zone/${piaSession}`);
    await expect(pia.page.getByTestId("session-title")).toHaveText(piaTitle);
    await openPanel(pia.page);
    await expect(pia.page.getByTestId("who-can-see-always")).toHaveText(
      `Admins and ${ADMIN_FIRST} can always see it: it runs on E2E Panel ${run}.`,
    );
    await closePanel(pia.page);

    // ---- the creator who left (D-12): reads, archives, can't prompt or change who sees it
    await f.del(`/api/v1/units/${web}/members/${piaId}`);
    await pia.page.reload();
    await expect(pia.page.getByTestId("session-title")).toHaveText(piaTitle);
    await expect(pia.page.getByTestId("composer-left-project")).toHaveText(
      `You left ${portalName}. You can still read and archive this session.`,
    );
    await expect(pia.page.getByTestId("composer")).toHaveCount(0);
    await openPanel(pia.page);
    await expect(panel(pia.page)).toHaveAttribute("data-editable", "false");
    await expect(pia.page.getByTestId("session-share")).toHaveCount(0);
    await expect(pia.page.getByTestId("visibility-readonly-note")).toHaveText(
      `You left ${portalName}, so you can't change this.`,
    );
    await closePanel(pia.page);
    await sessionActions(pia.page).click();
    await pia.page.getByRole(mobile ? "button" : "menuitem", { name: "Archive session" }).click();
    // 07.13.1.1.2 review WR-05: Archive asks first.
    await expect(pia.page.getByTestId("archive-session")).toContainText("This can't be undone.");
    await pia.page.getByTestId("archive-session-submit").click();
    await expect(pia.page).toHaveURL(/\/work-zone$/);
  } finally {
    await f.cleanup();
  }
});

test("the chip and its sheet keep the header calm at 390 and the icon readable in both themes", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "mobile", "phone-only checks");
  test.setTimeout(240_000);
  const run = `390c-${Date.now().toString(36)}`;
  const f = new Fixture(await apiAs(ADMIN));
  let grant: string | undefined;
  try {
    grant = await grantSessionAction(f.api, await userIdOf(f.api), G.DIFF_VIEW);
    const device = await f.device(`E2E Calm ${run}`, `calm-${run}`);
    const id = await f.session(device.projectId, `Calm header ${run}`);
    await page.goto("/login");
    await page.getByLabel("Email").fill(ADMIN.email);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
    await page
      .getByTestId("login-form")
      .getByRole("button", { name: /sign in|log in/i })
      .click();
    await expect(page).toHaveURL(/\/agent/);
    await page.goto(`/work-zone/${id}`);
    await expect(page.getByTestId("session-title")).toHaveText(`Calm header ${run}`);
    // One bar with the title and ⋯; the chip, with its words, is in the sheet ⋯ opens.
    const more = await sessionActions(page).boundingBox();
    expect(more?.width ?? 0, "Session actions width").toBeGreaterThanOrEqual(44);
    expect(more?.height ?? 0, "Session actions height").toBeGreaterThanOrEqual(44);
    await expect(chip(page)).toHaveCount(0);
    await expectNoSidewaysScroll(page, "session header");
    await showDetails(page);
    const icon = chip(page).locator("svg").first();
    expect(await contrastOf(icon)).toBeGreaterThanOrEqual(3);
    await page.emulateMedia({ colorScheme: "dark" });
    expect(await contrastOf(icon)).toBeGreaterThanOrEqual(3);
    await page.emulateMedia({ colorScheme: "light" });
    await expect(chip(page).getByTestId("visibility-chip-label")).toBeVisible();
    await expectChipHitArea(page);
    await expectNoSidewaysScroll(page, "session details");
    // The primitive's sheet close (Queue here) is 44 px too, its icon where the 32 px one was.
    await page.getByTestId("open-queue").click();
    const close = page.getByTestId("session-panel").getByRole("button", { name: "Close panel" });
    await expect(close).toBeVisible();
    const closeBox = await close.boundingBox();
    expect(closeBox?.width).toBeGreaterThanOrEqual(44);
    expect(closeBox?.height).toBeGreaterThanOrEqual(44);
    await close.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await blur(page);
    await captureReview(page, "session-header-390");
  } finally {
    try {
      if (grant) await f.del(`/api/v1/permission-rules/${grant}`);
    } finally {
      await f.cleanup();
    }
  }
});

test("an explicit owner denial clears a private picker and revokes Undo without closing the audience", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const tag = randomUUID().slice(0, 8);
  const f = new Fixture(await apiAs(ADMIN));
  const member = { name: "Alex Editor", email: `editor-${tag}@ocw.test`, password: randomUUID() };
  const other = { name: "Robin Reader", email: `reader-${tag}@ocw.test`, password: randomUUID() };
  let denyId: string | undefined;
  try {
    const owner = await ensureMember(f.api, member, "developer");
    const reader = await ensureMember(f.api, other, "developer");
    const project = await createTeamProject(f.api, {
      name: `Review ${tag}`,
      members: [{ userId: owner }, { userId: reader }],
    });
    f.projects.push(project);
    const device = await f.device(`Review ${tag}`, `review-${tag}`);
    await linkRepo(f.api, project.unitId, device.projectId);
    await shareDevice(f.api, device.deviceId, owner);
    await authorizeProjectLaunch(f.api, device, "claude-code", "plan");
    const editor = await apiAs(member);
    const id = await f.session(device.projectId, "Audience review", editor).finally(() => editor.dispose());
    const actor = await openAs(browser, member, info.project.name);
    f.contexts.push(actor.context);
    const { page } = actor;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    const puts = countPuts(page, id);
    const visibility = `${API_URL}/api/v1/work-sessions/${id}/visibility`;
    const share = page.getByTestId("session-share");
    const timeout = 20_000;
    async function deny() {
      const rule = await f.post<{ id: string }>("/api/v1/permission-rules", {
        effect: "deny",
        permission: "work_session.visibility",
        subjectKind: "user",
        subjectId: owner,
        scopeUnitId: project.unitId,
      });
      denyId = Id.parse(rule.id);
      await expect(panel(page)).toHaveAttribute("data-editable", "false", { timeout });
      await expect(panel(page).locator("[data-visibility-title]")).toBeFocused();
      await expect(panel(page).getByRole("radio")).toHaveCount(0);
      await expect(page.getByTestId("people-picker")).toHaveCount(0);
      await expect(page.getByTestId(`people-option-${reader}`)).toHaveCount(0);
      await expect(share).toHaveCount(0);
      if (!onPhone(page))
        await expect(chip(page)).toHaveAttribute("aria-label", /See who can see this session$/u);
    }
    async function restore() {
      await f.del(`/api/v1/permission-rules/${denyId}`);
      denyId = undefined;
      if (!onPhone(page)) await expect(share).toContainText("Share", { timeout });
      await expect(panel(page)).toHaveAttribute("data-editable", "true", { timeout });
      await expect(page.getByTestId("people-picker")).toHaveCount(0);
    }

    await showDetails(page);
    await expect(share).toContainText("Share", { timeout });
    await chip(page).press("Enter");
    await expect(panel(page)).toHaveAttribute("data-editable", "true");
    await expect(page.getByTestId("who-can-see-always")).toContainText(ADMIN_FIRST);
    // A late frame of the grants above starts the panel afresh, as any rights change does.
    await expect(async () => {
      await page.getByTestId("visibility-option-people").click({ timeout: 2_000 });
      await page.getByTestId("people-input").fill("Robin", { timeout: 2_000 });
      await expect(page.getByTestId(`people-option-${reader}`)).toBeVisible({ timeout: 4_000 });
    }).toPass({ timeout });
    await deny();
    expect(puts()).toBe(0);
    const refused = await page.request.put(visibility, {
      data: { kind: "owner" },
      headers: { origin: BASE_URL },
    });
    expect(refused.status()).toBe(403);
    // On a phone the chip is in the session's sheet, which gave way to the panel.
    if (!onPhone(page)) await expect(chip(page)).toHaveAttribute("data-kind", "project");
    await expectNoSeriousA11y(page, '[data-testid="visibility-panel"]', { requireAxe: true });
    await restore();

    const undo = page.locator("[data-sonner-toast]").getByRole("button", { name: "Undo", exact: true });
    await page.getByTestId("visibility-option-owner").locator("input").press("Space");
    if (!onPhone(page)) await expect(chip(page)).toHaveAttribute("data-kind", "owner", { timeout });
    await expect(undo).toBeVisible();
    await deny();
    await expect(undo).toHaveCount(0);
    expect(puts()).toBe(1);
    const response = await page.request.get(visibility, { headers: { origin: BASE_URL } });
    expect(response.status()).toBe(200);
    const decision = WorkSessionVisibilityView.parse(await response.json());
    expect(decision.kind).toBe("owner");
    expect(decision.viewerCan.change).toBe(false);
    await restore();

    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: viewport.height });
    await expect(page.getByTestId("visibility-sheet")).toBeVisible();
    const original = await page.evaluate(() => {
      const size = document.documentElement.style.fontSize;
      document.documentElement.style.fontSize = "200%";
      return size;
    });
    await expectNoSidewaysScroll(page);
    await expectTouchTargets(page, page.getByTestId("visibility-sheet"));
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, original);
    await page.setViewportSize(viewport);
    // A key pressed while the phone sheet still gives way to the desktop panel is lost with the sheet.
    if (info.project.name === "desktop") await expect(page.getByTestId("visibility-sheet")).toHaveCount(0);
    await expect(panel(page)).toHaveAttribute("data-editable", "true", { timeout });
    await page.getByTestId("visibility-option-project").locator("input").press("Space");
    if (!onPhone(page)) await expect(chip(page)).toHaveAttribute("data-kind", "project", { timeout });
    await expect.poll(puts, { timeout }).toBe(2);
    await closePanel(page);
    await expect(onPhone(page) ? sessionActions(page) : chip(page)).toBeFocused();
    await inDetails(page, () => expect(chip(page)).toHaveAttribute("data-kind", "project", { timeout }));
  } finally {
    try {
      if (denyId) await f.del(`/api/v1/permission-rules/${denyId}`);
    } finally {
      await f.cleanup();
    }
  }
});
