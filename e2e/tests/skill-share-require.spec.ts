import { randomBytes } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  expect,
  type Page,
  type Request,
  test,
} from "@playwright/test";
import { ApiError, Ok } from "../../packages/contracts/src/common.ts";
import { OrgUnit, OrgUnitList, UnitMemberList } from "../../packages/contracts/src/organization.ts";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { reviewScreen, tagOf } from "../support/agent-section";
import { clearNotices, noticeRow } from "../support/approvals-notices";
import { openSkills, publishSkill, seedPersonalSkill } from "../support/skills";
import { ADMIN } from "./env";

/**
 * Share, offers and Required, end to end (07.27-39; D-18, D-19; U-12, U-13). Against the isolated stack, through the
 * public API as the acting person only (no superuser, no database): Ana shares her personal skill with Mia and with the
 * team Sales from the Share dialog (one request), Mia installs one offer from her Notices and rejects another, Noa (a
 * Sales member reached by the team share's fan-out) installs from the skill page's banner, and Lia requires her
 * published team skill for Sales, the only team she leads, after which Mia cannot remove it and Lia cannot require it
 * for Finance. Each settled screen goes through `reviewScreen` (axe, names, sideways scroll, 44 px targets below 1024,
 * light and dark): `0727-skill-share`, `0727-skill-offer-notice`, `0727-skill-offer-banner`, `0727-skill-require`.
 *
 * The world is per Playwright project (`tagOf`: "1440" or "390") plus a 6-hex run id on every skill, so the two
 * projects and a retry never share a skill. Units and people are found or created (idempotent).
 */

const WAIT = { timeout: 30_000 };
const RUN = randomBytes(3).toString("hex");

// ---------------------------------------------------------------- the world

const personOf = (tag: string, first: string, last: string): Actor => ({
  name: `${first} ${last} ${tag}`,
  email: `${first.toLowerCase()}.skills.${tag}@ocw.test`,
  password: `${first.toLowerCase()}-skills-e2e-password-123`,
});

interface World {
  tag: string;
  admin: APIRequestContext;
  people: { ana: Actor; mia: Actor; noa: Actor; lia: Actor; fin: Actor };
  ids: { ana: string; mia: string; noa: string; lia: string; fin: string };
  sales: { id: string; name: string };
  finance: { id: string; name: string };
}

/** The error code of a refused request (`ApiError`), or `unknown`. */
async function errorCode(res: APIResponse): Promise<string> {
  try {
    const body = ApiError.safeParse(await res.json());
    return body.success ? body.data.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

async function parsed<T>(what: string, res: APIResponse, schema: { parse(data: unknown): T }): Promise<T> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await errorCode(res)}`);
  return schema.parse(await res.json());
}

async function okJson<T>(what: string, res: APIResponse): Promise<T> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await res.text()}`);
  return (await res.json()) as T;
}

const listUnits = async (api: APIRequestContext) =>
  (await parsed("GET /api/v1/units", await api.get("/api/v1/units"), OrgUnitList)).units;

const unitMembers = async (api: APIRequestContext, unitId: string) =>
  (
    await parsed(
      `GET /api/v1/units/${unitId}/members`,
      await api.get(`/api/v1/units/${unitId}/members`),
      UnitMemberList,
    )
  ).members;

// Copied from e2e/support/teams.ts:89-139 (frozen support; W4 specs keep their helpers local).
async function ensureUnit(
  admin: APIRequestContext,
  units: OrgUnit[],
  kind: "department" | "team",
  name: string,
  parentId: string | null,
): Promise<string> {
  const found = units.find((u) => u.kind === kind && u.name === name && u.parentId === parentId);
  if (found) return found.id;
  const created = await parsed(
    "POST /api/v1/units",
    await admin.post("/api/v1/units", { data: { kind, name, parentId } }),
    OrgUnit,
  );
  units.push(created);
  return created.id;
}

/** `unitId` holds exactly `want` (by user id and unit role): others are removed, missing ones added. */
async function setMembers(
  admin: APIRequestContext,
  unitId: string,
  want: Array<{ userId: string; role: "member" | "lead" }>,
): Promise<void> {
  const current = await unitMembers(admin, unitId);
  for (const m of current) {
    const wanted = want.find((w) => w.userId === m.userId);
    if (wanted && wanted.role === m.role) continue;
    await parsed(
      `DELETE /api/v1/units/${unitId}/members/${m.userId}`,
      await admin.delete(`/api/v1/units/${unitId}/members/${m.userId}`),
      Ok,
    );
  }
  const left = new Set((await unitMembers(admin, unitId)).map((m) => m.userId));
  for (const w of want) {
    if (left.has(w.userId)) continue;
    const res = await admin.post(`/api/v1/units/${unitId}/members`, { data: w });
    if (!res.ok())
      throw new Error(`POST /api/v1/units/${unitId}/members: HTTP ${res.status()} ${await errorCode(res)}`);
  }
}

/**
 * Ana, Mia and Noa (standard, members of `Sales <tag>`), Lia (org role lead, the unit's lead), Fin (standard, member of
 * `Finance <tag>`); both teams sit in the department `Skills org <tag>`. Invited by the admin, idempotent.
 */
async function setupWorld(project: string): Promise<World> {
  const tag = tagOf(project);
  const people = {
    ana: personOf(tag, "Ana", "Soto"),
    mia: personOf(tag, "Mia", "Lund"),
    noa: personOf(tag, "Noa", "Prat"),
    lia: personOf(tag, "Lia", "Moreno"),
    fin: personOf(tag, "Fin", "Okafor"),
  };
  const admin = await apiAs(ADMIN);
  const ids = {
    ana: await ensureMember(admin, people.ana, "standard"),
    mia: await ensureMember(admin, people.mia, "standard"),
    noa: await ensureMember(admin, people.noa, "standard"),
    lia: await ensureMember(admin, people.lia, "lead"),
    fin: await ensureMember(admin, people.fin, "standard"),
  };
  const units = await listUnits(admin);
  const dept = await ensureUnit(admin, units, "department", `Skills org ${tag}`, null);
  const sales = { id: await ensureUnit(admin, units, "team", `Sales ${tag}`, dept), name: `Sales ${tag}` };
  const finance = {
    id: await ensureUnit(admin, units, "team", `Finance ${tag}`, dept),
    name: `Finance ${tag}`,
  };
  await setMembers(admin, sales.id, [
    { userId: ids.ana, role: "member" },
    { userId: ids.mia, role: "member" },
    { userId: ids.noa, role: "member" },
    { userId: ids.lia, role: "lead" },
  ]);
  await setMembers(admin, finance.id, [{ userId: ids.fin, role: "member" }]);
  return { tag, admin, people, ids, sales, finance };
}

// ---------------------------------------------------------------- local helpers

interface NoticeRow {
  id: string;
  kind: string;
  title: string;
  link: { kind: string; skillId?: string; reviewId?: string } | null;
  createdAt: string;
}

/** The newest open notice of `kind` (optionally about one skill), or null (`GET /me/notices`). */
async function noticeOf(api: APIRequestContext, kind: string, skillId?: string): Promise<NoticeRow | null> {
  const { items } = await okJson<{ items: NoticeRow[] }>(
    "GET /me/notices",
    await api.get("/api/v1/me/notices"),
  );
  const found = items
    .filter((n) => n.kind === kind && (skillId === undefined || n.link?.skillId === skillId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return found[0] ?? null;
}

/** Waits for the notice (a share's offer reaches a team's members through a queued fan-out). */
async function waitNotice(api: APIRequestContext, kind: string, skillId: string): Promise<NoticeRow> {
  let found: NoticeRow | null = null;
  await expect
    .poll(
      async () => {
        found = await noticeOf(api, kind, skillId);
        return found !== null;
      },
      { ...WAIT, message: `${kind} notice for ${skillId}` },
    )
    .toBe(true);
  return found as unknown as NoticeRow;
}

/** Every request matching `method` and the path pattern from now on (each decision is asserted as one). */
function recordRequests(page: Page, method: string, path: RegExp): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    if (r.method() === method && path.test(new URL(r.url()).pathname)) seen.push(r);
  });
  return seen;
}

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

const skillUrl = (skillId: string, tab?: string) =>
  `${BASE_URL}/skills/${skillId}${tab ? `?tab=${tab}` : ""}`;

const skillBody = (title: string) => `# ${title}\n\nSteps the team follows, in order.\n`;

async function seedSkill(api: APIRequestContext, slug: string, title: string) {
  return seedPersonalSkill(api, {
    name: `${slug}-${RUN}`,
    title: `${title} ${RUN}`,
    description: `${title} for the share and require journey.`,
    body: skillBody(title),
  });
}

async function share(
  api: APIRequestContext,
  skillId: string,
  grants: Array<{ kind: "user" | "unit"; id: string; level: "use" | "edit" }>,
): Promise<void> {
  await okJson(`share ${skillId}`, await api.post(`/api/v1/skills/${skillId}/grants`, { data: { grants } }));
}

async function closeAll(...contexts: Array<BrowserContext | undefined>): Promise<void> {
  for (const c of contexts) await c?.close();
}

// ---------------------------------------------------------------- the journey

test.describe("skill sharing, offers and Required (07.27-39)", () => {
  test("share with people and a team, offers, the banner and require", async ({ browser }, info) => {
    test.setTimeout(300_000);
    const mobile = info.project.name === "mobile";
    const w = await setupWorld(info.project.name);
    const ana = await apiAs(w.people.ana);
    const mia = await apiAs(w.people.mia);
    const noa = await apiAs(w.people.noa);
    const lia = await apiAs(w.people.lia);

    // Seed: Ana's skill already shared with Lia (use); Lia's skill published to Sales (the admin reviews it).
    const supplier = await seedSkill(ana, "supplier-emails", "Supplier emails");
    const supplierTitle = `Supplier emails ${RUN}`;
    await share(ana, supplier.skillId, [{ kind: "user", id: w.ids.lia, level: "use" }]);
    const brand = await seedSkill(lia, "brand-voice", "Brand voice");
    await publishSkill(lia, w.admin, brand.skillId, { kind: "unit", unitId: w.sales.id });
    await clearNotices(mia);
    await clearNotices(noa);

    let anaCtx: BrowserContext | undefined;
    let miaCtx: BrowserContext | undefined;
    let noaCtx: BrowserContext | undefined;
    let liaCtx: BrowserContext | undefined;
    try {
      // ---- share: Ana stages Mia and Sales in the Share dialog; Lia is already shared.
      const anaSession = await openAs(browser, w.people.ana, info.project.name);
      anaCtx = anaSession.context;
      const page = anaSession.page;
      await page.goto(skillUrl(supplier.skillId, "access"));
      await page.getByTestId("skill-access-share").click();
      const dialog = page.getByTestId("skill-share-dialog");
      await expect(dialog).toBeVisible(WAIT);
      await expect(dialog.getByText("Already shared · 1 of 50")).toBeVisible();
      await expect(dialog.getByTestId("skill-grant").filter({ hasText: w.people.lia.name })).toBeVisible();

      const input = dialog.getByTestId("skill-share-input");
      await input.fill(w.people.mia.name);
      await dialog.getByRole("option", { name: w.people.mia.name }).click();
      await input.fill(w.sales.name);
      const salesOption = dialog.getByRole("option", { name: new RegExp(`^${w.sales.name} · \\d+ people$`) });
      await expect(salesOption).toBeVisible(WAIT);
      await expect(salesOption).toHaveText(`${w.sales.name} · 4 people`);
      await salesOption.click();
      const staged = dialog.locator("section").filter({ hasText: "To add" });
      await expect(staged.getByText(w.people.mia.name, { exact: true })).toBeVisible();
      await expect(staged.getByText(`${w.sales.name} · 4 people`)).toBeVisible();
      await expect(dialog.getByTestId("skill-share-level")).toContainText("Can use");
      await reviewScreen(page, "0727-skill-share", { root: '[data-testid="skill-share-dialog"]' });

      const grantsPosted = recordRequests(
        page,
        "POST",
        new RegExp(`/api/v1/skills/${supplier.skillId}/grants$`),
      );
      await dialog.getByTestId("skill-share-confirm").click();
      await expect(toastWith(page, "Shared with 2 people and teams. They'll get an offer.")).toBeVisible(
        WAIT,
      );
      await expect(dialog).toBeHidden();
      expect(grantsPosted, "one share request").toHaveLength(1);
      const grants = await okJson<Array<{ kind: string; grantee: { id: string }; level: string }>>(
        "grants",
        await ana.get(`/api/v1/skills/${supplier.skillId}/grants`),
      );
      expect(grants.map((g) => `${g.kind}:${g.grantee.id}:${g.level}`).sort()).toEqual(
        [`unit:${w.sales.id}:use`, `user:${w.ids.lia}:use`, `user:${w.ids.mia}:use`].sort(),
      );
      await expect(page.getByTestId("skill-grants").getByTestId("skill-grant")).toHaveCount(3);

      // ---- offer-notice: Mia's skill.offered notice with Install, View and Reject.
      const offered = await waitNotice(mia, "skill.offered", supplier.skillId);
      const miaSession = await openAs(browser, w.people.mia, info.project.name);
      miaCtx = miaSession.context;
      const miaPage = miaSession.page;
      await miaPage.goto(`${BASE_URL}/agent/notices`);
      const row = noticeRow(miaPage, offered.id);
      await expect(row).toBeVisible(WAIT);
      await expect(row).toContainText(`${w.people.ana.name} shared «${supplierTitle}» with you`);
      const acts = row.getByTestId("notice-offer-actions");
      await expect(acts.getByTestId("notice-offer-install")).toBeVisible(WAIT);
      const order = await acts.evaluate((el) =>
        [...el.children].map((c) => (c as HTMLElement).dataset.testid ?? ""),
      );
      expect(order).toEqual(
        mobile
          ? ["notice-offer-install", "notice-offer-view", "notice-offer-reject"]
          : ["notice-offer-install", "notice-offer-reject", "notice-offer-view"],
      );
      if (mobile) {
        // Below 1024 the acts stack full width.
        const box = await acts.boundingBox();
        for (const id of ["notice-offer-install", "notice-offer-view", "notice-offer-reject"]) {
          const b = await acts.getByTestId(id).boundingBox();
          expect(Math.round(b?.width ?? 0), `${id} is full width`).toBe(Math.round(box?.width ?? -1));
        }
      }
      await reviewScreen(miaPage, "0727-skill-offer-notice", { root: '[data-testid="notices-list"]' });

      const installs = recordRequests(
        miaPage,
        "POST",
        new RegExp(`/api/v1/skill-offers/${supplier.skillId}/install$`),
      );
      await acts.getByTestId("notice-offer-install").click();
      await expect(
        toastWith(miaPage, `Installed «${supplierTitle}». Your agents can use it now.`),
      ).toBeVisible(WAIT);
      expect(installs, "one install request").toHaveLength(1);
      await miaPage.goto(`${BASE_URL}/agent/notices?tab=done`);
      const doneRow = noticeRow(miaPage, offered.id);
      await expect(doneRow.getByTestId("notice-offer-state")).toHaveAttribute(
        "data-offer",
        "installed",
        WAIT,
      );
      await expect(doneRow.getByTestId("notice-offer-state")).toHaveText("Installed");
      await expect(doneRow.getByTestId("notice-offer-actions")).toHaveCount(0);

      // A second offer, rejected from the notice: it stays in Shared with me.
      const notes = await seedSkill(ana, "meeting-notes", "Meeting notes");
      await share(ana, notes.skillId, [{ kind: "user", id: w.ids.mia, level: "use" }]);
      const notesOffer = await waitNotice(mia, "skill.offered", notes.skillId);
      await miaPage.goto(`${BASE_URL}/agent/notices`);
      const notesRow = noticeRow(miaPage, notesOffer.id);
      const rejects = recordRequests(
        miaPage,
        "POST",
        new RegExp(`/api/v1/skill-offers/${notes.skillId}/reject$`),
      );
      await notesRow.getByTestId("notice-offer-reject").click();
      await expect(
        toastWith(miaPage, "Rejected. It stays in Shared with me if you change your mind."),
      ).toBeVisible(WAIT);
      expect(rejects, "one reject request").toHaveLength(1);
      await openSkills(miaPage, "shared");
      const notesListed = miaPage.locator(`[data-testid="skill-row"][data-skill-id="${notes.skillId}"]`);
      await expect(notesListed).toBeVisible(WAIT);
      await expect(notesListed).toContainText("You rejected this");

      // ---- offer-banner: Noa is offered through the team share; she installs from the skill page.
      await waitNotice(noa, "skill.offered", supplier.skillId);
      const noaSession = await openAs(browser, w.people.noa, info.project.name);
      noaCtx = noaSession.context;
      const noaPage = noaSession.page;
      await noaPage.goto(skillUrl(supplier.skillId));
      const banner = noaPage.getByTestId("skill-offer-banner");
      await expect(banner).toBeVisible(WAIT);
      await expect(banner).toContainText(w.people.ana.name);
      await expect(banner.getByTestId("skill-offer-install")).toBeVisible();
      await expect(banner.getByTestId("skill-offer-reject")).toBeVisible();
      await reviewScreen(noaPage, "0727-skill-offer-banner", { root: '[data-testid="skill-page"]' });
      const noaInstalls = recordRequests(
        noaPage,
        "POST",
        new RegExp(`/api/v1/skill-offers/${supplier.skillId}/install$`),
      );
      await banner.getByTestId("skill-offer-install").click();
      await expect(banner).toBeHidden(WAIT);
      await expect(noaPage.getByTestId("skill-installed").first()).toBeVisible(WAIT);
      expect(noaInstalls, "one install request from the banner").toHaveLength(1);

      // ---- require: Lia requires Brand voice for Sales, the only team she leads.
      const liaSession = await openAs(browser, w.people.lia, info.project.name);
      liaCtx = liaSession.context;
      const liaPage = liaSession.page;
      await liaPage.goto(skillUrl(brand.skillId, "access"));
      await liaPage.getByTestId("skill-require").click();
      const require = liaPage.getByTestId("skill-require-dialog");
      await expect(require).toBeVisible(WAIT);
      await expect(require.getByRole("radio", { name: "The whole company" })).toHaveCount(0);
      await require.getByTestId("skill-require-unit").click();
      const options = liaPage.getByRole("option");
      await expect(options.filter({ hasText: w.sales.name })).toBeVisible(WAIT);
      await expect(options.filter({ hasText: w.finance.name })).toHaveCount(0);
      await options.filter({ hasText: w.sales.name }).click();
      await expect(options).toHaveCount(0);

      const impact = await okJson<{ people: number }>(
        "impact",
        await lia.get(`/api/v1/skills/${brand.skillId}/rules/impact?target=unit:${w.sales.id}`),
      );
      const peopleWords = impact.people === 1 ? "1 person" : `${impact.people} people`;
      await expect(require.getByRole("status")).toHaveText(
        `It's installed for ${peopleWords} in ${w.sales.name}. They can't remove it.`,
        WAIT,
      );
      await expect(require.getByRole("radio", { name: "Follow stable" })).toBeChecked();
      await reviewScreen(liaPage, "0727-skill-require", { root: '[data-testid="skill-require-dialog"]' });

      const rulesPosted = recordRequests(
        liaPage,
        "POST",
        new RegExp(`/api/v1/skills/${brand.skillId}/rules$`),
      );
      await require.getByTestId("skill-require-confirm").click();
      await expect(toastWith(liaPage, `is required for ${w.sales.name}.`)).toBeVisible(WAIT);
      await expect(require).toBeHidden();
      expect(rulesPosted, "one rule request").toHaveLength(1);
      await expect(liaPage.getByTestId("skill-rule").filter({ hasText: w.sales.name })).toBeVisible(WAIT);

      // ---- after require: Mia cannot remove it, and Lia cannot require it for Finance.
      await miaPage.goto(skillUrl(brand.skillId));
      await expect(miaPage.getByTestId("skill-required").first()).toBeVisible(WAIT);
      await expect(miaPage.getByTestId("skill-installed")).toHaveCount(0);
      await expect(miaPage.getByTestId("skill-uninstall")).toHaveCount(0);
      const uninstall = await mia.delete(`/api/v1/skills/${brand.skillId}/install`);
      expect(uninstall.status(), "a required skill cannot be uninstalled").toBe(409);
      expect(await errorCode(uninstall)).toBe("skill_mandatory");

      const rulesBefore = await okJson<unknown[]>(
        "rules",
        await lia.get(`/api/v1/skills/${brand.skillId}/rules`),
      );
      expect(rulesBefore).toHaveLength(1);
      const finance = await lia.post(`/api/v1/skills/${brand.skillId}/rules`, {
        data: { target: { kind: "unit", unitId: w.finance.id }, version: "stable" },
      });
      expect(finance.status(), "a lead requires only for the teams she leads").toBe(403);
      expect(await errorCode(finance)).toBe("forbidden");
      const rulesAfter = await okJson<unknown[]>(
        "rules",
        await lia.get(`/api/v1/skills/${brand.skillId}/rules`),
      );
      expect(rulesAfter).toEqual(rulesBefore);
    } finally {
      await closeAll(anaCtx, miaCtx, noaCtx, liaCtx);
      for (const api of [ana, mia, noa, lia, w.admin]) await api.dispose();
    }
  });
});
