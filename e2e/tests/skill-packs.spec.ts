import { type APIRequestContext, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { SkillPackDetailResponse, SkillPackListResponse } from "../../packages/contracts/src/skill-store";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { reviewScreen } from "../support/agent-section";
import { openSkills, syncCatalog } from "../support/skills";
import { ADMIN } from "./env";

/**
 * 07.45-15 (D-18, D-19, D-20, D-21, D-22, D-30): built-in skill packs against the real API. Skills → Explore starts
 * with the Packs grid (one column at 390, several at 1440); Install pack installs a pack in one tap and the toast's
 * Undo removes exactly what it installed; My skills then lists the pack's skills; the pack page shows who it is for,
 * Install / Uninstall pack (a sticky bar at 390) and the skills as standard rows with their own Install; only an admin
 * (a server `requireTargets`) sees Require for…; a catalog skill's page says Part of with links and has the OCW chip
 * and no write acts; a search finds packs and catalog skills.
 *
 * The catalog is synced first through the test-only route. The member is spec-local and per project
 * (`pia-0745-packs-<width>@ocw.test`), so the two projects never share installs; Require for… is opened, never
 * confirmed, so no rule is left behind. `afterAll` uninstalls the pack's skills through the pack route.
 */

test.describe.configure({ mode: "serial" });

const WAIT = { timeout: 20_000 };
const PACK = "everyday-work";
const PACK_TITLE = "Everyday work";

let admin: APIRequestContext;
let pia: APIRequestContext;
let member: Actor;
/** The pack's skills as the API lists them for the member (ids by name). */
let skills: Record<string, string> = {};

const tagOf = (project: string) => (project === "mobile" ? "390" : "1440");

async function packDetail(api: APIRequestContext): Promise<SkillPackDetailResponse> {
  const res = await api.get(`/api/v1/skills/packs/${PACK}`);
  expect(res.ok(), `GET /skills/packs/${PACK}: ${res.status()}`).toBe(true);
  return SkillPackDetailResponse.parse(await res.json());
}

async function uninstallPack(api: APIRequestContext): Promise<void> {
  const res = await api.delete(`/api/v1/skills/packs/${PACK}/install`);
  expect(res.ok(), `DELETE the pack install: ${res.status()}`).toBe(true);
}

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

async function closeAll(context: BrowserContext, errors: string[]): Promise<void> {
  await context.close();
  expect(errors, "console errors").toEqual([]);
}

/** How many columns a CSS grid lays out. */
const columnsOf = (page: Page, testId: string) =>
  page
    .getByTestId(testId)
    .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length);

const card = (page: Page, id = PACK) => page.locator(`[data-testid="pack-card"][data-pack-id="${id}"]`);

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixtures argument before testInfo
test.beforeAll(async ({}, info) => {
  info.setTimeout(180_000);
  const tag = tagOf(info.project.name);
  member = {
    name: `Pia Moreno ${tag}`,
    email: `pia-0745-packs-${tag}@ocw.test`,
    password: `pia-0745-packs-${tag}-password-1`,
  };
  admin = await apiAs(ADMIN);
  await ensureMember(admin, member, "standard");
  pia = await apiAs(member);
  await syncCatalog(admin);
  // A second sync changes nothing (idempotent).
  expect((await syncCatalog(admin)).changed).toBe(false);
  await uninstallPack(pia);
  const detail = await packDetail(pia);
  expect(detail.pack.skillCount).toBeGreaterThan(0);
  skills = Object.fromEntries(detail.skills.flatMap((r) => (r.id ? [[r.name, r.id]] : [])));
  expect(Object.keys(skills)).toContain("meeting-notes");
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixtures argument before testInfo
test.afterAll(async ({}, info) => {
  info.setTimeout(60_000);
  try {
    if (pia) await uninstallPack(pia);
  } finally {
    await pia?.dispose();
    await admin?.dispose();
  }
});

test("Explore starts with Packs; Install pack, its exact Undo, and My skills lists the pack's skills", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const { context, page } = await openAs(browser, member, info.project.name);
  const errors = watchConsole(page);
  try {
    await openSkills(page, "explore");
    const packs = page.getByTestId("skills-packs");
    await expect(packs).toBeVisible(WAIT);
    // Packs come first, before every existing Explore group.
    const order = await page
      .locator('[data-testid="skills-packs"], [data-testid="skills-group"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-group")));
    expect(order[0]).toBe("packs");
    const listed = SkillPackListResponse.parse(await (await pia.get("/api/v1/skills/packs")).json());
    await expect(page.getByTestId("pack-card")).toHaveCount(listed.packs.length);
    await expect(card(page)).toContainText(PACK_TITLE);
    await expect(card(page)).toContainText(`${listed.packs.find((p) => p.id === PACK)?.skillCount} skills`);
    const columns = await columnsOf(page, "pack-grid");
    if (mobile) expect(columns, "one column at 390").toBe(1);
    else expect(columns, "several columns at 1440").toBeGreaterThanOrEqual(3);
    await reviewScreen(page, "0745-explore-packs", { touch: '[data-testid="skills-page"]' });

    // Install pack, then Undo: exactly what it installed goes away.
    await card(page)
      .getByRole("button", { name: `Install pack ${PACK_TITLE}` })
      .click();
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: `Installed «${PACK_TITLE}»` });
    await expect(toast).toBeVisible(WAIT);
    await toast.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await packDetail(pia)).pack.installedCount, WAIT).toBe(0);
    await expect(card(page).getByTestId("pack-state")).toHaveCount(0, WAIT);

    // Install it again and keep it: Installed on the card, the skills in My skills › In use.
    await card(page)
      .getByRole("button", { name: `Install pack ${PACK_TITLE}` })
      .click();
    await expect(card(page).getByTestId("pack-state")).toHaveText("Installed", WAIT);
    await page.getByTestId("skills-tab-mine").click();
    const inUse = page.locator('[data-testid="skills-group"][data-group="in_use"]');
    for (const id of Object.values(skills)) {
      await expect(inUse.locator(`[data-testid="skill-row"][data-skill-id="${id}"]`)).toHaveAttribute(
        "data-state",
        "installed",
        WAIT,
      );
    }
  } finally {
    await closeAll(context, errors);
  }
});

test("the pack page: who it is for, Uninstall pack, one skill's own Install, the sticky bar at 390", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const { context, page } = await openAs(browser, member, info.project.name);
  const errors = watchConsole(page);
  try {
    await page.goto(`${BASE_URL}/skills/packs/${PACK}`);
    await expect(page.getByTestId("pack-page")).toBeVisible(WAIT);
    await expect(page.getByTestId("pack-roles")).toContainText("For: everyone");
    // A member holds no target: no Require for….
    await expect(page.getByTestId("pack-page-require")).toHaveCount(0);

    await page.getByTestId("pack-page-uninstall").click();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: `Uninstalled «${PACK_TITLE}»` }),
    ).toBeVisible(WAIT);
    await expect.poll(async () => (await packDetail(pia)).pack.installedCount, WAIT).toBe(0);

    // One skill from its row.
    const row = page.locator(`[data-testid="skill-row"][data-skill-id="${skills["meeting-notes"]}"]`);
    await row.getByRole("button", { name: /^Install/ }).click();
    await expect(row).toHaveAttribute("data-state", "installed", WAIT);

    if (mobile) {
      const bar = page.getByTestId("pack-page-sticky");
      await expect(bar).toBeVisible();
      await expect(bar.getByTestId("pack-page-install-mobile")).toBeEnabled();
      await expect(page.getByTestId("pack-page-install")).toBeHidden();
      // The bar stays on screen while the rows scroll under it.
      const box = await bar.boundingBox();
      expect(box && box.y + box.height).toBeLessThanOrEqual(844 + 1);
    } else {
      await expect(page.getByTestId("pack-page-sticky")).toBeHidden();
      await expect(page.getByTestId("pack-page-install")).toBeVisible();
    }
    await reviewScreen(page, "0745-pack-page", { touch: '[data-testid="pack-page"]' });

    // Install pack from the page installs the rest.
    await page.getByTestId(mobile ? "pack-page-install-mobile" : "pack-page-install").click();
    await expect
      .poll(async () => {
        const d = await packDetail(pia);
        return d.pack.installedCount === d.pack.skillCount;
      }, WAIT)
      .toBe(true);

    // An unknown id is the unavailable state: the API's 404 is the only error the browser logs for it.
    const before = errors.length;
    await page.goto(`${BASE_URL}/skills/packs/no-such-pack`);
    await expect(page.getByTestId("pack-unavailable")).toBeVisible(WAIT);
    const logged = errors.splice(before);
    expect(
      logged.every((e) => /status of 404/.test(e)),
      `only the 404: ${logged.join(" | ")}`,
    ).toBe(true);
    // A malformed id never reaches the API (checked before any request): unavailable, and nothing logged.
    const packReads: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/v1/skills/packs/")) packReads.push(r.url());
    });
    await page.goto(`${BASE_URL}/skills/packs/${encodeURIComponent("Bad;Id")}`);
    await expect(page.getByTestId("pack-unavailable")).toBeVisible(WAIT);
    expect(packReads, "no pack read for a malformed id").toEqual([]);
  } finally {
    await closeAll(context, errors);
  }
});

test("an admin sees Require for… and its pack-mode dialog", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, ADMIN, info.project.name);
  const errors = watchConsole(page);
  try {
    await page.goto(`${BASE_URL}/skills/packs/${PACK}`);
    const require = page.getByTestId("pack-page-require");
    await expect(require).toBeVisible(WAIT);
    await require.click();
    const dialog = page.getByTestId("skill-require-dialog");
    await expect(dialog).toBeVisible(WAIT);
    await expect(dialog).toContainText(`Require “${PACK_TITLE}” for…`);
    await expect(dialog).toContainText("The whole company");
    await expect(dialog).toContainText(/Its \d+ skills are installed for everyone in the company/);
    await expect(dialog.getByTestId("skill-require-confirm")).toHaveText("Require pack");
    await reviewScreen(page, "0745-pack-require", { touch: '[data-testid="skill-require-dialog"]' });
    // Never confirmed: no rule is left behind.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await closeAll(context, errors);
  }
});

test("a catalog skill's page shows Part of and the OCW chip without write acts; search finds packs and skills", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const { context, page } = await openAs(browser, member, info.project.name);
  const errors = watchConsole(page);
  try {
    await page.goto(`${BASE_URL}/skills/${skills["meeting-notes"]}`);
    await expect(page.getByTestId("skill-page")).toHaveAttribute("data-scope", "ocw", WAIT);
    const partOf = page.getByTestId("skill-part-of");
    await expect(partOf).toContainText("Part of:");
    await expect(partOf.getByRole("link", { name: PACK_TITLE })).toHaveAttribute(
      "href",
      `/skills/packs/${PACK}`,
    );
    await expect(page.getByTestId("skill-share")).toHaveCount(0);
    await test.step("More holds no Delete", async () => {
      await page.getByTestId("skill-more").click();
      await expect(page.getByTestId("skill-more-copy-link")).toBeVisible(WAIT);
      await expect(page.getByTestId("skill-more-delete")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("skill-more-copy-link")).toBeHidden(WAIT);
    });
    // The screen check runs on Versions (Part of is in the header on every tab): the Overview body renders the
    // catalog's GFM checklists as unlabeled task-list checkboxes, a shared Markdown renderer defect logged in the
    // phase's deferred-items.md.
    await test.step("screen check on Versions", async () => {
      await page.getByTestId("skill-tab-versions").click({ timeout: 15_000 });
      await expect(page).toHaveURL(/[?&]tab=versions/);
      await expect(partOf).toBeVisible();
      await reviewScreen(page, "0745-catalog-skill", { touch: '[data-testid="skill-page"]' });
    });

    // Part of leads to the pack page.
    await partOf.getByRole("link", { name: PACK_TITLE }).click({ timeout: 15_000 });
    await expect(page).toHaveURL(`${BASE_URL}/skills/packs/${PACK}`);
    await expect(page.getByTestId("pack-page")).toBeVisible(WAIT);

    // Search in Explore reaches packs and catalog skills.
    await page.goto(`${BASE_URL}/skills?tab=explore&q=meeting`);
    await expect(card(page)).toBeVisible(WAIT);
    const catalog = page.locator('[data-testid="skills-group"][data-group="catalog"]');
    await expect(
      catalog.locator(`[data-testid="skill-row"][data-skill-id="${skills["meeting-notes"]}"]`),
    ).toBeVisible(WAIT);
    await expect(page.getByRole("status").filter({ hasText: /pack/ })).toBeVisible();
  } finally {
    await closeAll(context, errors);
  }
});
