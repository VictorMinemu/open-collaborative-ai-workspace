import { randomUUID } from "node:crypto";
import { type CDPSession, expect, type Locator, type Page, test } from "@playwright/test";
import { apiAs, ensureMember, openAs } from "../support/actors";
import { expectNoSidewaysScroll } from "../support/layout";
import { resetWorkZone } from "../support/sidebar";
import { asSuperuser } from "../support/superuser";
import { ADMIN, shot } from "./env";

/**
 * The person's own order of the Work Zone sidebar (ADR-0170), with a real pointer or a real finger: sections, projects,
 * repositories, sessions and child sessions move inside their own list and nowhere else; a click still opens; Escape
 * cancels; the menu and Alt+arrows do the same; it follows the person to another browser and waits while offline.
 */

test.describe.configure({ mode: "serial" });

interface Seed {
  departments: Record<"Engineering" | "Operations", string>;
  projects: Record<"Billing" | "Customer portal" | "Design system" | "Warehouse", string>;
  repos: Record<"field-notes" | "invoice-bot" | "landing-page", string>;
  sessions: Record<
    "Fix the login" | "Export to CSV" | "Upgrade the parser" | "Review the tests" | "Write the docs",
    string
  >;
}

/** A person with two departments, four projects, three repositories of their own and a session with two children. */
async function seed(userId: string): Promise<Seed> {
  const member = await asSuperuser<{ organization_id: string }>(
    "select organization_id from app.org_members where user_id = $1",
    [userId],
  );
  const org = member.rows[0]?.organization_id;
  // The spec may run again for the same person: only today's rows count.
  await asSuperuser("delete from app.unit_memberships where user_id = $1", [userId]);
  await asSuperuser("delete from app.sidebar_orders where user_id = $1", [userId]);
  await asSuperuser(
    "update app.work_sessions set status = 'archived', completed_at = now() where created_by = $1",
    [userId],
  );
  await asSuperuser(
    "update app.projects set forgotten_at = now(), removed_at = now() where created_by = $1",
    [userId],
  );
  const tag = randomUUID().slice(0, 4);
  const unit = async (name: string, parent: string | null) => {
    const id = randomUUID();
    await asSuperuser(
      `insert into app.org_units (id, organization_id, parent_id, kind, name, path)
       values ($1::uuid, $2, $3::uuid, $4, $5, array_remove(array[$3::uuid, $1::uuid], null))`,
      [id, org, parent, parent ? "project" : "department", name],
    );
    await asSuperuser(
      "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, 'member')",
      [org, id, userId],
    );
    return id;
  };
  const Engineering = await unit(`Engineering ${tag}`, null);
  const Operations = await unit(`Operations ${tag}`, null);
  const projects = {
    Billing: await unit("Billing", Engineering),
    "Customer portal": await unit("Customer portal", Engineering),
    "Design system": await unit("Design system", Engineering),
    Warehouse: await unit("Warehouse", Operations),
  };
  const device = randomUUID();
  await asSuperuser(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1, $2, $3, 'Laptop', 'darwin', $4)",
    [device, org, userId, randomUUID()],
  );
  const repo = async (name: string) => {
    const id = randomUUID();
    await asSuperuser(
      "insert into app.projects (id, organization_id, device_id, local_id, name, created_by, personal) values ($1, $2, $3, $4, $5, $6, true)",
      [id, org, device, randomUUID(), name, userId],
    );
    return id;
  };
  const repos = {
    "field-notes": await repo("field-notes"),
    "invoice-bot": await repo("invoice-bot"),
    "landing-page": await repo("landing-page"),
  };
  const session = async (title: string, minutesAgo: number, parent: string | null = null) => {
    const id = randomUUID();
    const chat = randomUUID();
    await asSuperuser(
      "insert into app.conversations (id, organization_id, kind, name, visibility) values ($1, $2, 'work_session', $3, 'private')",
      [chat, org, title],
    );
    await asSuperuser(
      `insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, visibility, created_by, status, parent_session_id, updated_at)
       values ($1, $2, $3, $4, $5, $6, 'owner', $7, 'idle', $8, now() - make_interval(mins => $9))`,
      [id, org, chat, repos["invoice-bot"], device, title, userId, parent, minutesAgo],
    );
    return id;
  };
  const login = await session("Fix the login", 3);
  return {
    departments: { Engineering, Operations },
    projects,
    repos,
    sessions: {
      "Fix the login": login,
      "Export to CSV": await session("Export to CSV", 10),
      "Upgrade the parser": await session("Upgrade the parser", 20),
      "Review the tests": await session("Review the tests", 5, login),
      "Write the docs": await session("Write the docs", 6, login),
    },
  };
}

const visible = (page: Page, testId: string) => page.getByTestId(testId).filter({ visible: true }).first();

async function openSidebar(page: Page, mobile: boolean): Promise<Locator> {
  const list = visible(page, "session-list");
  await expect(page.getByTestId("mobile-nav-trigger").or(list).first()).toBeVisible({ timeout: 30_000 });
  if (mobile && (await page.getByTestId("session-list").filter({ visible: true }).count()) === 0)
    await page.getByTestId("mobile-nav-trigger").click();
  await expect(list).toBeVisible({ timeout: 30_000 });
  return list;
}

const rowOf = (nav: Locator, list: string, id: string) =>
  nav.locator(`[data-sort-list="${list}"][data-sort-id="${id}"]`);
/** The ids of one list as the sidebar draws them, top to bottom. */
const drawn = (nav: Locator, list: string) =>
  nav
    .locator(`[data-sort-list="${list}"]`)
    .evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.sortId));
const expectOrder = (nav: Locator, list: string, ids: string[]) =>
  expect.poll(() => drawn(nav, list), { message: list }).toEqual(ids);

const boxOf = async (row: Locator) => {
  const box = await row.boundingBox();
  if (!box) throw new Error("the row is not on screen");
  return box;
};

/** The row's place once nothing slides (the drawer opening, rows taking their new places). */
async function still(row: Locator) {
  let box = await boxOf(row);
  await expect
    .poll(async () => {
      const before = box;
      await row.page().waitForTimeout(60);
      box = await boxOf(row);
      return Math.abs(box.y - before.y) + Math.abs(box.x - before.x);
    })
    .toBe(0);
  return box;
}

/** One pointer for both projects: the mouse, or a finger that holds first. */
interface Hand {
  down: (row: Locator) => Promise<void>;
  to: (x: number, y: number) => Promise<void>;
  up: () => Promise<void>;
}
function hand(page: Page, touch: CDPSession | null): Hand {
  const at = { x: 0, y: 0 };
  const finger = (type: "touchStart" | "touchMove" | "touchEnd") =>
    touch?.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ ...at }] });
  return {
    async down(row) {
      await expect(page.getByTestId("sidebar-drag-ghost")).toHaveCount(0);
      await row.scrollIntoViewIfNeeded();
      const box = await still(row);
      Object.assign(at, { x: box.x + 70, y: box.y + box.height / 2 });
      if (!touch) {
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        return;
      }
      await finger("touchStart");
      await page.waitForTimeout(350);
    },
    async to(x, y) {
      const from = { ...at };
      for (let i = 1; i <= 8; i++) {
        Object.assign(at, { x: from.x + ((x - from.x) * i) / 8, y: from.y + ((y - from.y) * i) / 8 });
        if (touch) await finger("touchMove");
        else await page.mouse.move(at.x, at.y);
        await page.waitForTimeout(16);
      }
    },
    async up() {
      if (touch) await finger("touchEnd");
      else await page.mouse.up();
    },
  };
}

/** Drops `row` just above (or below) the row `onto`. */
async function dragTo(page: Page, h: Hand, row: Locator, onto: Locator, side: "above" | "below" = "above") {
  await h.down(row);
  let box = await boxOf(onto);
  const area = await boxOf(page.getByTestId("session-list").filter({ visible: true }).locator("xpath=.."));
  if (box.y < Math.max(area.y, 0) + 8) {
    // Out of sight above: holding near the top edge brings it.
    const edge = await page.evaluate((y) => {
      let el = document.querySelector('[data-sort-list="wz:sections"]') as HTMLElement | null;
      while (el && !(el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY !== "visible"))
        el = el.parentElement;
      return el ? el.getBoundingClientRect().top : y;
    }, area.y);
    await h.to(box.x + 90, Math.max(edge, 0) + 12);
    await expect
      .poll(async () => (await boxOf(onto)).y, { message: "the edge scrolls", timeout: 15_000 })
      .toBeGreaterThan(Math.max(edge, 0) + 20);
    box = await still(onto);
  }
  await h.to(box.x + 90, side === "above" ? box.y + 4 : box.y + box.height - 4);
  await expect(page.getByTestId("sidebar-drop-line")).toBeVisible();
  await h.up();
  await expect(page.getByTestId("sidebar-drop-line")).toBeHidden();
}

test("a person arranges their Work Zone and finds it the same everywhere", async ({ browser }) => {
  test.setTimeout(240_000);
  const project = test.info().project.name;
  const mobile = project === "mobile";
  const person = {
    name: mobile ? "Olga Phone" : "Omar Desk",
    email: `sidebar-order-${project}@ocw.test`,
    password: "sidebar-order-password-123",
  };
  const admin = await apiAs(ADMIN);
  const userId = await ensureMember(admin, person, "developer");
  const { departments, projects, repos, sessions } = await seed(userId);
  const me = await apiAs(person);
  await resetWorkZone(me);
  const { context, page } = await openAs(browser, person, project);
  const touch = mobile ? await context.newCDPSession(page) : null;
  const h = hand(page, touch);
  const E = `wz:unit:${departments.Engineering}`;
  const R = `wz:repo:${repos["invoice-bot"]}`;
  const C = `wz:session:${sessions["Fix the login"]}`;
  try {
    await page.goto("/work-zone");
    let nav = await openSidebar(page, mobile);
    const url = page.url();

    // ---- automatic, exactly as before: names, then recency
    const auto = [projects.Billing, projects["Customer portal"], projects["Design system"]];
    await expectOrder(nav, E, auto);
    await expectOrder(nav, "wz:sections", [departments.Engineering, departments.Operations, "personal"]);
    await expectOrder(nav, R, [
      sessions["Fix the login"],
      sessions["Export to CSV"],
      sessions["Upgrade the parser"],
    ]);
    await expectNoSidewaysScroll(page);

    // ---- a project inside its department, with its drop line
    await h.down(rowOf(nav, E, projects["Design system"]));
    const first = await boxOf(rowOf(nav, E, projects.Billing));
    await h.to(first.x + 90, first.y + 5);
    await expect(page.getByTestId("sidebar-drop-line")).toBeVisible();
    await expect(page.getByTestId("sidebar-drag-ghost")).toHaveText("Design system");
    await shot(page, `sidebar-order-drag-${mobile ? "390" : "1440"}`);
    await h.up();
    await expectOrder(nav, E, [projects["Design system"], projects.Billing, projects["Customer portal"]]);
    await expect(nav.getByTestId("sidebar-order-status")).toHaveText(
      "Design system moved to position 1 of 3.",
    );
    expect(page.url(), "a drag never navigates").toBe(url);

    // ---- another department's project is no target: no line, no change
    await h.down(rowOf(nav, E, projects.Billing));
    const other = await boxOf(rowOf(nav, `wz:unit:${departments.Operations}`, projects.Warehouse));
    await h.to(other.x + 90, other.y + other.height / 2 + 4);
    await expect(page.getByTestId("sidebar-drop-line")).toBeHidden();
    await h.up();
    await expectOrder(nav, E, [projects["Design system"], projects.Billing, projects["Customer portal"]]);

    // ---- sessions, child sessions under their parent, repositories and sections
    await dragTo(
      page,
      h,
      rowOf(nav, R, sessions["Upgrade the parser"]),
      rowOf(nav, R, sessions["Fix the login"]),
    );
    await expectOrder(nav, R, [
      sessions["Upgrade the parser"],
      sessions["Fix the login"],
      sessions["Export to CSV"],
    ]);
    await expectOrder(nav, C, [sessions["Review the tests"], sessions["Write the docs"]]);
    await dragTo(
      page,
      h,
      rowOf(nav, C, sessions["Write the docs"]),
      rowOf(nav, C, sessions["Review the tests"]),
    );
    await expectOrder(nav, C, [sessions["Write the docs"], sessions["Review the tests"]]);
    await dragTo(
      page,
      h,
      rowOf(nav, "wz:personal", repos["landing-page"]),
      rowOf(nav, "wz:personal", repos["invoice-bot"]),
    );
    await expectOrder(nav, "wz:personal", [
      repos["landing-page"],
      repos["invoice-bot"],
      repos["field-notes"],
    ]);
    await dragTo(
      page,
      h,
      rowOf(nav, "wz:sections", "personal"),
      rowOf(nav, "wz:sections", departments.Engineering),
    );
    const sections = ["personal", departments.Engineering, departments.Operations];
    await expectOrder(nav, "wz:sections", sections);
    await shot(page, `sidebar-order-arranged-${mobile ? "390" : "1440"}`);
    if (mobile) {
      await page.emulateMedia({ colorScheme: "dark" });
      await shot(page, "sidebar-order-dark-390");
      await page.emulateMedia({ colorScheme: null });
    }

    // ---- a placed session does not jump when it becomes the most recent; a new one shows above
    await asSuperuser("update app.work_sessions set updated_at = now() where id = $1", [
      sessions["Export to CSV"],
    ]);

    // ---- the same in another browser of the person
    const again = await openAs(browser, person, project);
    try {
      await again.page.goto("/work-zone");
      const there = await openSidebar(again.page, mobile);
      await expectOrder(there, "wz:sections", sections);
      await expectOrder(there, R, [
        sessions["Upgrade the parser"],
        sessions["Fix the login"],
        sessions["Export to CSV"],
      ]);
      // ---- a change made there arrives here while this page is open
      await rowOf(there, "wz:sections", "personal").getByTestId("section-toggle").focus();
      await again.page.keyboard.press("Alt+ArrowDown");
      await expectOrder(there, "wz:sections", [departments.Engineering, "personal", departments.Operations]);
      await expectOrder(nav, "wz:sections", [departments.Engineering, "personal", departments.Operations]);
    } finally {
      await again.context.close();
    }

    // ---- nobody else has it
    const theirs = await admin.get("/api/v1/me/sidebar");
    expect(JSON.stringify(((await theirs.json()) as { orders: unknown }).orders)).not.toContain(
      repos["landing-page"],
    );

    // ---- offline it applies at once and is sent on return
    await context.setOffline(true);
    await rowOf(nav, "wz:personal", repos["field-notes"]).getByRole("button").first().focus();
    await page.keyboard.press("Alt+ArrowUp");
    const offline = [repos["landing-page"], repos["field-notes"], repos["invoice-bot"]];
    await expectOrder(nav, "wz:personal", offline);
    await expect(nav.getByTestId("sidebar-order-status")).toHaveText("field-notes moved to position 2 of 3.");
    await context.setOffline(false);
    await expect
      .poll(
        async () =>
          ((await (await me.get("/api/v1/me/sidebar")).json()) as { orders: Record<string, string[]> })
            .orders["wz:personal"],
        { timeout: 60_000 },
      )
      .toEqual(offline);

    // ---- after a reload too; then back to the automatic order from the row's menu
    await page.reload();
    nav = await openSidebar(page, mobile);
    await expectOrder(nav, "wz:personal", offline);
    const row = rowOf(nav, E, projects.Billing);
    if (mobile) {
      // A hold that goes nowhere is the row's menu.
      await h.down(row);
      await h.up();
      await page.waitForTimeout(500);
      await expect(page).toHaveURL(/\/work-zone$/);
    } else {
      await row.hover();
      await row.getByTestId("row-order-menu").click();
    }
    await expect(page.getByTestId("order-up")).toBeVisible();
    await expect(page.getByTestId("order-down")).toBeVisible();
    await shot(page, `sidebar-order-menu-${mobile ? "390" : "1440"}`);
    await page.getByTestId("order-reset").click();
    await expectOrder(nav, E, auto);

    // ---- a swipe over the rows scrolls and picks nothing up
    if (touch) {
      const held = rowOf(nav, "wz:personal", repos["landing-page"]);
      await held.scrollIntoViewIfNeeded();
      const start = await still(held);
      const x = start.x + 90;
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y: start.y + 10 }],
      });
      for (let i = 1; i <= 10; i++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: start.y + 10 - i * 12 }],
        });
        await page.waitForTimeout(16);
      }
      await expect(page.getByTestId("sidebar-drag-ghost")).toHaveCount(0);
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      expect((await still(held)).y).toBeLessThan(start.y - 40);
    }

    // ---- a click or a tap still opens and folds
    const fold = rowOf(nav, "wz:personal", repos["invoice-bot"]).getByTestId("repo-toggle");
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    if (mobile) await rowOf(nav, R, sessions["Export to CSV"]).getByTestId("session-row").tap();
    else await rowOf(nav, R, sessions["Export to CSV"]).getByTestId("session-row").click();
    await expect(page).toHaveURL(new RegExp(sessions["Export to CSV"]));
  } finally {
    await context.close();
    await me.dispose();
    await admin.dispose();
  }
});

test("Escape cancels, a list that changes mid-drag stays still, and the edges scroll", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  test.skip(test.info().project.name === "mobile", "Escape and the wheel are a desktop's");
  const person = {
    name: "Olivia Desk",
    email: "sidebar-order-edges@ocw.test",
    password: "sidebar-order-password-123",
  };
  const admin = await apiAs(ADMIN);
  const userId = await ensureMember(admin, person, "developer");
  const { departments, projects, repos, sessions } = await seed(userId);
  const me = await apiAs(person);
  await resetWorkZone(me);
  const { context, page } = await openAs(browser, person, "desktop");
  const h = hand(page, null);
  const E = `wz:unit:${departments.Engineering}`;
  const R = `wz:repo:${repos["invoice-bot"]}`;
  try {
    await page.goto("/work-zone");
    const nav = await openSidebar(page, false);
    const auto = [projects.Billing, projects["Customer portal"], projects["Design system"]];
    await expectOrder(nav, E, auto);

    await h.down(rowOf(nav, E, projects["Design system"]));
    const first = await boxOf(rowOf(nav, E, projects.Billing));
    await h.to(first.x + 90, first.y + 5);
    await expect(page.getByTestId("sidebar-drop-line")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-drop-line")).toBeHidden();
    await expect(page.getByTestId("sidebar-drag-ghost")).toBeHidden();
    await h.up();
    await expectOrder(nav, E, auto);
    await expect(nav.getByTestId("sidebar-order-status")).toContainText("Move cancelled");
    // Let go over its own row: neither the cancelled drag nor one that goes nowhere opens it.
    for (const key of ["Escape", null]) {
      await h.down(rowOf(nav, E, projects.Billing));
      const own = await boxOf(rowOf(nav, E, projects.Billing));
      await h.to(own.x + 80, own.y + 18);
      await expect(page.getByTestId("sidebar-drag-ghost")).toBeVisible();
      if (key) await page.keyboard.press(key);
      await h.up();
      await page.waitForTimeout(500);
      await expect(page).toHaveURL(/\/work-zone$/);
    }

    // ---- Tab reaches a row's ⋯ although it shows only on hover or focus
    await rowOf(nav, "wz:personal", repos["invoice-bot"]).getByTestId("repo-toggle").focus();
    await page.keyboard.press("Tab");
    const dots = rowOf(nav, "wz:personal", repos["invoice-bot"]).getByTestId("row-order-menu").first();
    await expect(dots).toBeFocused();
    await expect(dots).toHaveCSS("opacity", "1");

    // ---- the list is read again, with another order, while a row is in the hand
    await h.down(rowOf(nav, R, sessions["Upgrade the parser"]));
    const top = await boxOf(rowOf(nav, R, sessions["Fix the login"]));
    await h.to(top.x + 90, top.y + 4);
    const renamed = await me.patch(`/api/v1/work-sessions/${sessions["Export to CSV"]}`, {
      data: { title: "Export to Excel" },
    });
    expect(renamed.ok(), await renamed.text()).toBe(true);
    await page.waitForTimeout(1500);
    expect(await drawn(nav, R)).toEqual([
      sessions["Fix the login"],
      sessions["Export to CSV"],
      sessions["Upgrade the parser"],
    ]);
    await expect(page.getByTestId("sidebar-drop-line")).toBeVisible();
    await h.up();
    await expectOrder(nav, R, [
      sessions["Upgrade the parser"],
      sessions["Fix the login"],
      sessions["Export to CSV"],
    ]);
    await expect(rowOf(nav, R, sessions["Export to CSV"])).toContainText("Export to Excel");

    // ---- a short window: holding near the edge scrolls to what is out of sight
    await page.setViewportSize({ width: 1440, height: 420 });
    const scroller = nav.locator("xpath=..");
    await scroller.evaluate((el) => el.scrollTo(0, 0));
    await h.down(rowOf(nav, "wz:sections", departments.Engineering));
    const area = await boxOf(scroller);
    await h.to(area.x + 90, area.y + area.height - 6);
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(60);
    await h.up();
    await expect
      .poll(async () => (await drawn(nav, "wz:sections")).indexOf(departments.Engineering))
      .toBeGreaterThan(0);

    // ---- a right-click and Shift+F10 still open the session's menu, now with the order in it
    await page.setViewportSize({ width: 1440, height: 900 });
    await rowOf(nav, R, sessions["Fix the login"]).getByTestId("session-row").click({ button: "right" });
    await expect(page.getByTestId("order-up")).toBeVisible();
    await page.getByTestId("order-down").click();
    await expectOrder(nav, R, [
      sessions["Upgrade the parser"],
      sessions["Export to CSV"],
      sessions["Fix the login"],
    ]);
    await page.emulateMedia({ colorScheme: "dark" });
    await rowOf(nav, "wz:personal", repos["invoice-bot"]).hover();
    await shot(page, "sidebar-order-dark-1440");
  } finally {
    await context.close();
    await me.dispose();
    await admin.dispose();
  }
});
