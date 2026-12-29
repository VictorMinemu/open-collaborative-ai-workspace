import {
  type APIRequestContext,
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  type Actor,
  apiAs,
  BASE_URL,
  createChannel,
  ensureMember,
  joinChannel,
  openAs,
} from "../support/actors";
import {
  answeredChat,
  freshPersonalAgent,
  readAll,
  reviewScreen,
  startCell,
  updateChat,
} from "../support/agent-section";
import { postAs } from "../support/chat";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN } from "./env";

/**
 * A person's sidebar (ADR-0159): the Work Zone starts closed and keeps what the person opens, in any browser; their own
 * groups of chats and of an agent's chats are created, renamed, ordered, filled (menu or drag) and deleted without
 * touching a chat; something new stays in sight in a closed group; a chat they lost leaves the group without its name.
 */

test.describe.configure({ mode: "serial" });

/** One person per project, so desktop and phone never share a state. */
const personOf = (project: string): Actor => ({
  name: project === "mobile" ? "Mara Phone" : "Dana Desk",
  email: `sidebar-${project}@ocw.test`,
  password: "sidebar-e2e-password-123",
});

let admin: APIRequestContext;
let me: APIRequestContext;
let person: Actor;
let userId = "";
let mobile = false;
let project = "";
let run = "";
const channels: Record<"launch" | "press" | "legal", string> = { launch: "", press: "", legal: "" };

test.beforeAll(async () => {
  const info = test.info();
  project = info.project.name;
  mobile = project === "mobile";
  run = Date.now().toString(36);
  person = personOf(project);
  admin = await apiAs(ADMIN);
  userId = await ensureMember(admin, person, "developer");
  me = await apiAs(person);
  for (const name of ["launch", "press"] as const) {
    channels[name] = await createChannel(admin, `${name}-${run}`);
    await joinChannel(me, channels[name]);
  }
  channels.legal = await createChannel(admin, `legal-${run}`, "private");
  const added = await admin.post(`/api/v1/channels/${channels.legal}/members`, {
    data: { kind: "user", id: userId },
  });
  expect(added.ok(), `add to the private channel: ${added.status()} ${await added.text()}`).toBe(true);
});

test.afterAll(async () => {
  await me?.dispose();
  await admin?.dispose();
});

const nav = (page: Page, testId: string) => page.getByTestId(testId).filter({ visible: true }).first();

/** The whole sidebar: the groups sit above the channel list. */
const sidebarRoot = () => (mobile ? "[data-mobile-nav]" : '[data-testid="section-sidebar"]');
const chatSidebar = (page: Page) => page.locator(sidebarRoot());

/** A section's sidebar: a column on desktop, the navigation drawer on a phone. */
async function openNav(page: Page, testId: string): Promise<Locator> {
  const list = nav(page, testId);
  await expect(page.getByTestId("mobile-nav-trigger").or(list).first()).toBeVisible({ timeout: 30_000 });
  if (mobile && (await page.getByTestId(testId).filter({ visible: true }).count()) === 0)
    await page.getByTestId("mobile-nav-trigger").click();
  await expect(list).toBeVisible({ timeout: 30_000 });
  return list;
}

const groupIn = (list: Locator, name: string) =>
  list
    .getByTestId("sidebar-group")
    .filter({ has: list.page().getByRole("button", { name: new RegExp(`^${name}`) }) });
const chatIn = (scope: Locator, id: string) => scope.locator(`[data-sidebar-chat="${id}"]`);

/** "Move to group" on a chat's row, then the group in the picker (created on the way when it is new). */
async function moveByMenu(page: Page, list: Locator, chatId: string, group: string, create = false) {
  const row = chatIn(list, chatId).first();
  if (!mobile) await row.hover();
  await row.getByTestId("move-to-group").click();
  const picker = page.getByTestId("group-picker");
  await expect(picker).toBeVisible();
  if (create) {
    await picker.getByTestId("group-option-new").click();
    await nameGroup(page, group);
  } else await picker.getByTestId("group-option").filter({ hasText: group }).click();
  await expect(picker).toBeHidden();
}

async function nameGroup(page: Page, name: string) {
  const dialog = page.getByTestId("group-name-dialog");
  await dialog.getByTestId("group-name").fill(name);
  await dialog.getByTestId("group-name-save").click();
  await expect(dialog).toBeHidden();
}

async function groupMenu(page: Page, group: Locator): Promise<Locator> {
  await group.hover();
  await group.getByTestId("sidebar-group-options").click();
  const menu = page.getByTestId("sidebar-group-menu");
  await expect(menu).toBeVisible();
  return menu;
}

const openPerson = (browser: Browser) => openAs(browser, person, project);

test("Work Zone starts closed, keeps what I open and shows it in another browser", async ({ browser }) => {
  test.setTimeout(240_000);
  let device: FakeDeviceHandle | null = null;
  let team: TeamProject | null = null;
  const opened: Array<Awaited<ReturnType<typeof openAs>>> = [];
  try {
    device = await startFakeDevice(admin, { name: `Sidebar ${run}`, projectName: `sidebar-${run}` });
    team = await createTeamProject(admin, { name: `Launch plan ${run}`, members: [{ userId }] });
    await linkRepo(admin, team.unitId, device.projectId);
    const started = await admin.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: `Write the plan ${run}`,
        visibility: { kind: "project" },
      },
    });
    expect(started.ok(), `start a session: ${started.status()} ${await started.text()}`).toBe(true);

    const first = await openPerson(browser);
    opened.push(first);
    await first.page.goto(`${BASE_URL}/work-zone`);
    let list = await openNav(first.page, "session-list");
    const section = (scope: Locator) => scope.getByTestId("sidebar-section").first();
    await expect(section(list)).toHaveAttribute("data-collapsed", "true", { timeout: 30_000 });
    await expect(list.getByTestId(`project-row-${team.unitId}`)).toHaveCount(0);
    await expect(list.getByTestId("session-row")).toHaveCount(0);
    await reviewScreen(first.page, "13b-work-zone-first-entry", { root: '[data-testid="session-list"]' });

    // The department shows its projects; each project opens on its own chevron.
    await section(list).getByTestId("section-toggle").click();
    await expect(list.getByTestId(`project-row-${team.unitId}`)).toBeVisible();
    await expect(list.getByTestId("session-row")).toHaveCount(0);
    await list.getByTestId("project-toggle").first().click();
    await expect(list.getByTestId("session-row")).toHaveCount(1);
    await reviewScreen(first.page, "13b-work-zone-open", { root: '[data-testid="session-list"]' });

    const second = await openPerson(browser);
    opened.push(second);
    await second.page.goto(`${BASE_URL}/work-zone`);
    list = await openNav(second.page, "session-list");
    await expect(list.getByTestId("session-row")).toHaveCount(1, { timeout: 30_000 });

    // Folding it there reaches the first browser without a reload.
    await list.getByTestId("project-toggle").first().click();
    await expect(list.getByTestId("session-row")).toHaveCount(0);
    await expect(nav(first.page, "session-list").getByTestId("session-row")).toHaveCount(0, {
      timeout: 15_000,
    });
  } finally {
    for (const o of opened) await o.context.close();
    if (team) await removeTeamProject(admin, team);
    await device?.stop();
  }
});

test("a fold made offline is applied at once, survives and reaches the server on return", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { context, page } = await openPerson(browser);
  try {
    await page.goto(`${BASE_URL}/chat/${channels.launch}`);
    const list = await openNav(page, "channel-list");
    const org = list.locator('[data-testid="sidebar-section"][data-unit-id="org"]');
    await expect(org).toBeVisible();
    await context.setOffline(true);
    await org.getByTestId("section-toggle").click();
    await expect(org).toHaveAttribute("data-collapsed", "true");
    const saved = async () => {
      const res = await me.get("/api/v1/me/sidebar");
      return ((await res.json()) as { sections: Record<string, boolean> }).sections["chat:org"];
    };
    expect(await saved()).not.toBe(false);
    await context.setOffline(false);
    await expect.poll(saved, { timeout: 45_000 }).toBe(false);
    await org.getByTestId("section-toggle").click();
    await expect.poll(saved, { timeout: 15_000 }).toBe(true);
  } finally {
    await context.close();
  }
});

test("without the sidebar's state the lists still show, and nobody asks for it in a loop", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, page } = await openPerson(browser);
  try {
    let asked = 0;
    await page.route("**/api/v1/me/sidebar", (route) => {
      asked += 1;
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: '{"error":{"code":"not_found","message":"Not found"}}',
      });
    });
    await page.goto(`${BASE_URL}/chat/${channels.launch}`);
    const list = await openNav(page, "channel-list");
    await expect(list.getByTestId("channel-link").first()).toBeVisible();
    await page.waitForTimeout(3_000);
    await expect(list.getByTestId("channel-link").first()).toBeVisible();
    expect(asked).toBeLessThanOrEqual(3);
  } finally {
    await context.close();
  }
});

test("my groups of chats: create, move, rename, order, unread in a closed group, lost access and delete", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { context, page } = await openPerson(browser);
  try {
    await page.goto(`${BASE_URL}/chat/${channels.launch}`);
    await openNav(page, "channel-list");
    const list = chatSidebar(page);

    // Two groups: one from the header, one while moving a chat.
    await nav(page, "new-group").click();
    await nameGroup(page, "Campaigns");
    await expect(groupIn(list, "Campaigns").getByTestId("sidebar-group-empty")).toBeVisible();
    await moveByMenu(page, list, channels.legal, "Paperwork", true);
    await expect(chatIn(groupIn(list, "Paperwork"), channels.legal)).toBeVisible();
    // A chat is in one place only.
    await expect(chatIn(list, channels.legal)).toHaveCount(1);

    await moveByMenu(page, list, channels.launch, "Campaigns");
    await expect(chatIn(groupIn(list, "Campaigns"), channels.launch)).toBeVisible();
    if (mobile) await moveByMenu(page, list, channels.press, "Campaigns");
    else await chatIn(list, channels.press).dragTo(groupIn(list, "Campaigns"));
    await expect(chatIn(groupIn(list, "Campaigns"), channels.press)).toBeVisible();
    // The groups' own targets: the views above and "More channels" below are older and smaller on a phone.
    const groupsOnly = { root: sidebarRoot(), touch: '[data-testid="chat-groups"]' };
    await reviewScreen(page, "13b-chat-groups", groupsOnly);

    // The picker says where the chat is and offers the way out.
    const row = chatIn(list, channels.press);
    if (!mobile) await row.hover();
    await row.getByTestId("move-to-group").click();
    await expect(page.getByTestId("group-picker")).toBeVisible();
    await reviewScreen(page, "13b-group-picker", { root: '[data-testid="group-picker"]' });
    await page.getByTestId("group-option-none").click();
    await expect(chatIn(groupIn(list, "Campaigns"), channels.press)).toHaveCount(0);
    await expect(chatIn(list, channels.press)).toHaveCount(1);
    await moveByMenu(page, list, channels.press, "Campaigns");

    // Rename and order.
    let menu = await groupMenu(page, groupIn(list, "Campaigns"));
    if (mobile) await expectTouchTargets(page, menu);
    await reviewScreen(page, "13b-group-menu", { root: '[data-testid="sidebar-group-menu"]' });
    await menu.getByTestId("sidebar-group-rename").click();
    await nameGroup(page, "Marketing");
    const names = () =>
      list
        .getByTestId("sidebar-group")
        .evaluateAll((els) =>
          els.map((e) => /^(Marketing|Paperwork)/.exec(e.querySelector("button")?.textContent ?? "")?.[1]),
        );
    await expect.poll(names).toEqual(["Marketing", "Paperwork"]);
    menu = await groupMenu(page, groupIn(list, "Marketing"));
    await menu.getByTestId("sidebar-group-down").click();
    await expect.poll(names).toEqual(["Paperwork", "Marketing"]);
    if (!mobile) {
      await groupIn(list, "Marketing")
        .getByTestId("sidebar-group-header")
        .dragTo(groupIn(list, "Paperwork").getByTestId("sidebar-group-header"));
      await expect.poll(names).toEqual(["Marketing", "Paperwork"]);
    }

    // Closed: the open chat stays; a new message brings its chat into sight, unread.
    await groupIn(list, "Marketing").getByTestId("section-toggle").click();
    await expect(groupIn(list, "Marketing")).toHaveAttribute("data-collapsed", "true");
    await expect(chatIn(list, channels.press)).toHaveCount(0);
    await postAs(admin, channels.press, "The press kit is ready.");
    await expect(chatIn(groupIn(list, "Marketing"), channels.press)).toBeVisible({ timeout: 15_000 });
    await reviewScreen(page, "13b-closed-group-unread", groupsOnly);

    // The same in another browser, right after signing in.
    const other = await openPerson(browser);
    try {
      await other.page.goto(`${BASE_URL}/chat/${channels.launch}`);
      await openNav(other.page, "channel-list");
      const there = chatSidebar(other.page);
      await expect(groupIn(there, "Marketing")).toHaveAttribute("data-collapsed", "true", {
        timeout: 30_000,
      });
      await expect(chatIn(groupIn(there, "Paperwork"), channels.legal)).toBeVisible();
    } finally {
      await other.context.close();
    }

    // Access lost: the chat leaves the group, and its name is nowhere on the page nor in the API's answer.
    const removed = await admin.delete(`/api/v1/channels/${channels.legal}/members/user/${userId}`);
    expect(removed.ok(), `remove from the channel: ${removed.status()} ${await removed.text()}`).toBe(true);
    await expect(chatIn(list, channels.legal)).toHaveCount(0, { timeout: 15_000 });
    await expect(groupIn(list, "Paperwork")).toBeVisible();
    expect(await page.content()).not.toContain(`legal-${run}`);
    expect(await (await me.get("/api/v1/me/sidebar")).text()).not.toContain(channels.legal);

    // Deleting a group with chats asks first and gives them back to the list; an empty one goes at once.
    menu = await groupMenu(page, groupIn(list, "Marketing"));
    await menu.getByTestId("sidebar-group-delete").click();
    await expect(page.getByTestId("group-delete-dialog")).toBeVisible();
    await reviewScreen(page, "13b-group-delete", { root: '[data-testid="group-delete-dialog"]' });
    await page.getByTestId("group-delete-confirm").click();
    await expect(groupIn(list, "Marketing")).toHaveCount(0);
    await expect(chatIn(list, channels.press)).toHaveCount(1);
    await expect(chatIn(list, channels.launch)).toHaveCount(1);
    await expectNoSidewaysScroll(page, "chat sidebar");
    menu = await groupMenu(page, groupIn(list, "Paperwork"));
    await menu.getByTestId("sidebar-group-delete").click();
    await expect(list.getByTestId("sidebar-group")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("groups of my agent's chats, from the row's menu; the chats stay when the group goes", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const agent = await freshPersonalAgent(person, userId);
  const skipped = await me.post(`/api/v1/agents/${agent.id}/onboarding`, { data: { action: "skip" } });
  expect(skipped.ok(), `skip the interview: ${skipped.status()}`).toBe(true);
  // Answered and read: a working or unread chat would stay in sight in a closed group.
  const cell = await startCell();
  const contract = await answeredChat(cell, me, agent.id, "Draft the supplier contract");
  const trip = await answeredChat(cell, me, agent.id, "Plan the trip to Lisbon");
  await cell.stop();
  await readAll(me, agent.id);
  await updateChat(me, contract, { title: "Supplier contract", emoji: "memo" });
  await updateChat(me, trip, { title: "Trip to Lisbon", emoji: "target" });
  const { context, page } = await openPerson(browser);
  try {
    await page.goto(`${BASE_URL}/agent/${agent.id}${mobile ? "" : `/c/${trip}`}`);
    const row = (id: string) => page.locator(`[data-testid="agent-chat-row"][data-chat-id="${id}"]`);
    await expect(row(contract)).toBeVisible({ timeout: 30_000 });
    await row(contract).hover();
    await row(contract).getByTestId("agent-chat-row-menu-button").click();
    await page.getByTestId("agent-row-group").click();
    await page.getByTestId("group-option-new").click();
    await nameGroup(page, "Suppliers");
    const group = page
      .getByTestId("sidebar-group")
      .filter({ has: page.getByRole("button", { name: /^Suppliers/ }) });
    await expect(group.locator(`[data-chat-id="${contract}"]`)).toBeVisible();
    await expect(row(contract)).toHaveCount(1);
    await reviewScreen(page, "13b-agent-groups");

    await group.getByTestId("section-toggle").click();
    await expect(group).toHaveAttribute("data-collapsed", "true");
    await expect(row(contract)).toHaveCount(0);
    await page.reload();
    await expect(group).toHaveAttribute("data-collapsed", "true", { timeout: 30_000 });

    const menu = await groupMenu(page, group);
    await menu.getByTestId("sidebar-group-delete").click();
    await page.getByTestId("group-delete-confirm").click();
    await expect(group).toHaveCount(0);
    await expect(row(contract)).toBeVisible();
  } finally {
    await context.close();
  }
});
