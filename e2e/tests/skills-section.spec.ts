import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  ApplySkillImportResponse,
  SkillImportView,
  SkillListResponse,
  type SkillListTab,
} from "../../packages/contracts/src/skill-store";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { reviewScreen } from "../support/agent-section";
import { openSkills, publishSkill, requireSkill, seedPersonalSkill } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { skillArchive, skillMdText } from "../support/zip-fixtures";
import { ADMIN } from "./env";

/**
 * 07.27-36 Task 1 (D-15, D-62; UI-SPEC § 1.1-1.5, § 4.4): the Skills section against the real API. Skills sits in the
 * nav right after Agent (the rail at 1440, the drawer at 390); `/skills` has five tabs (`?tab=`), each with the groups of
 * § 1.3 and rows that say their state and scope; search filters the tab and states the count; a new member sees the
 * empty Yours while In use still lists the built-in skill and what the company requires; with the `skills` module off
 * the nav entry is gone and `/skills` explains it in place.
 *
 * The world is spec-local (people `<name>-0727-section@ocw.test`; units "Sales {tag}", "Support {tag}", "Atlas {tag}"
 * with `{tag}` the project's width; team, project and company skills and the two Report writers carry a run suffix in
 * their names, since a published skill is archived, never deleted, and its unit stays: D-09). It is built through the
 * public routes only (form path, share, publish, require, install, reject and a ZIP import), and torn down in `afterAll`
 * (and before building, so a crashed run leaves nothing behind): installs removed, rules stopped, team, project and
 * company skills archived, grants removed, personal skills deleted and Mia's module access restored.
 */

test.describe.configure({ mode: "serial" });

const WAIT = { timeout: 20_000 };

const personOf = (first: string, last: string): Actor => ({
  name: `${first} ${last}`,
  email: `${first.toLowerCase()}-0727-section@ocw.test`,
  password: `${first.toLowerCase()}-0727-section-password-1`,
});
const ANA = personOf("Ana", "Ruiz");
const MIA = personOf("Mia", "Chen");
const LIA = personOf("Lia", "Park");
const NORA = personOf("Nora", "Vidal");
/** The spec's admin (publishes and requires the company skills; ADMIN reviews what Sam publishes). */
const SAM = personOf("Sam", "Lee");

type Who = "ana" | "mia" | "lia" | "nora" | "sam";

interface World {
  tag: string;
  ids: Record<Who, string>;
  units: { sales: string; support: string; atlas: string };
  names: { sales: string; support: string; atlas: string };
  skills: {
    supplier: string;
    weekly: string;
    anaReport: string;
    liaReport: string;
    triage: string;
    atlas: string;
    brand: string;
    style: string;
    pipeline: string;
    meeting: string;
  };
}

let admin: APIRequestContext;
let apis: Record<Who, APIRequestContext>;
let world: World;

// ---------------------------------------------------------------- API helpers (spec-local; shared support is frozen)

async function ok(res: APIResponse, what: string): Promise<APIResponse> {
  if (!res.ok()) throw new Error(`${what}: ${res.status()} ${await res.text()}`);
  return res;
}

async function json<T>(res: APIResponse, what: string): Promise<T> {
  return (await (await ok(res, what)).json()) as T;
}

async function listTab(api: APIRequestContext, tab: SkillListTab, q = ""): Promise<SkillListResponse> {
  const qs = new URLSearchParams({ tab, ...(q ? { q } : {}) });
  return SkillListResponse.parse(await json(await api.get(`/api/v1/skills?${qs}`), `GET /skills?${qs}`));
}

/** Mia's `skills` module: off through a user-subject deny rule, on again by removing it (`enabled: true`). */
async function setMiaSkills(enabled: boolean): Promise<void> {
  await ok(
    await apis.sam.put("/api/v1/module-access", {
      data: {
        module: "skills",
        scopeUnitId: null,
        subject: { kind: "user", userId: world.ids.mia },
        enabled,
      },
    }),
    `skills ${enabled ? "on" : "off"} for Mia`,
  );
}

/** A unit by kind, name and parent, created as the org admin; its people set through the members route. */
async function unitOf(
  kind: "department" | "team" | "project",
  name: string,
  parentId: string | null,
  members: Array<{ userId: string; role: "member" | "lead" }>,
): Promise<string> {
  // A unit that ever held a skill stays (D-09: its skills are archived, never deleted), so a kept database reuses it.
  const units = (
    await json<{ units: Array<{ id: string; name: string; kind: string; parentId: string | null }> }>(
      await admin.get("/api/v1/units"),
      "list units",
    )
  ).units;
  const found = units.find((u) => u.kind === kind && u.name === name && u.parentId === parentId);
  const unit =
    found ??
    (await json<{ id: string }>(
      await admin.post("/api/v1/units", { data: { kind, name, parentId } }),
      `create ${kind} ${name}`,
    ));
  const current = await json<{ members: Array<{ userId: string }> }>(
    await admin.get(`/api/v1/units/${unit.id}/members`),
    `members of ${name}`,
  );
  for (const m of members) {
    if (current.members.some((c) => c.userId === m.userId)) continue;
    await ok(await admin.post(`/api/v1/units/${unit.id}/members`, { data: m }), `add ${m.userId} to ${name}`);
  }
  return unit.id;
}

/**
 * A personal skill brought in through the import routes, as a browser would (D-29): create the import, PUT the archive
 * to the presigned URL, mark it uploaded, wait for the preview, apply every skill with the preview's hash. The skill is
 * flagged outside content by the import itself.
 */
async function importThroughApi(
  api: APIRequestContext,
  archive: { name: string; buffer: Buffer },
): Promise<string> {
  const started = await json<{ importId: string; upload?: { url: string } }>(
    await api.post("/api/v1/skill-imports", {
      data: { source: "zip", filename: archive.name, bytes: archive.buffer.length },
    }),
    `start the import of ${archive.name}`,
  );
  if (!started.upload) throw new Error(`import of ${archive.name}: no upload URL`);
  const put = await fetch(started.upload.url, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(archive.buffer),
  });
  if (!put.ok) throw new Error(`upload ${archive.name}: ${put.status} ${await put.text()}`);
  await ok(await api.post(`/api/v1/skill-imports/${started.importId}/uploaded`), `uploaded ${archive.name}`);
  let view: SkillImportView | null = null;
  await expect
    .poll(
      async () => {
        view = SkillImportView.parse(
          await json(await api.get(`/api/v1/skill-imports/${started.importId}`), "read the import"),
        );
        return view.status;
      },
      { ...WAIT, message: `${archive.name} read` },
    )
    .toBe("ready");
  const ready = view as unknown as SkillImportView;
  if (!ready.previewHash) throw new Error(`import of ${archive.name}: no preview hash`);
  const applied = ApplySkillImportResponse.parse(
    await json(
      await api.post(`/api/v1/skill-imports/${started.importId}/apply`, {
        data: { names: ready.skills.map((s) => s.name), previewHash: ready.previewHash },
      }),
      `apply ${archive.name}`,
    ),
  );
  if (applied.outcome !== "created" || !applied.skills[0])
    throw new Error(`import of ${archive.name}: nothing created`);
  return applied.skills[0].skillId;
}

/**
 * Ana's imports aged past the daily window (five a day, D-29) so repeated runs never meet the cap; test-only, as the
 * e2e superuser on the isolated database.
 */
async function ageImports(userId: string): Promise<void> {
  await asSuperuser(
    "update app.skill_imports set created_at = created_at - interval '25 hours' where owner_user_id = $1 and created_at > now() - interval '24 hours'",
    [userId],
  );
}

const shareWith = (api: APIRequestContext, skillId: string, userId: string) =>
  api
    .post(`/api/v1/skills/${skillId}/grants`, {
      data: { grants: [{ kind: "user", id: userId, level: "use" }] },
    })
    .then((res) => ok(res, `share ${skillId}`));

/**
 * Everything this spec made, undone through the public routes: Ana's installs of team and project skills removed,
 * those skills' rules stopped and the skills archived (D-09: a team or project skill is never deleted, and its unit
 * stays), personal skills' grants removed and the skills deleted, Sam's company skills' rules stopped and archived.
 */
async function tearDown(ids: Record<Who, string>): Promise<void> {
  const stopAndArchive = async (skillId: string, name: string) => {
    const rules = await json<Array<{ id: string }>>(
      await apis.sam.get(`/api/v1/skills/${skillId}/rules`),
      `rules of ${name}`,
    );
    for (const r of rules) {
      await ok(await apis.sam.delete(`/api/v1/skills/${skillId}/rules/${r.id}`), `stop rule of ${name}`);
    }
    await ok(await apis.sam.post(`/api/v1/skills/${skillId}/archive`), `archive ${name}`);
  };
  // Team and project skills Ana reads (she is in every unit of this spec).
  const team = await listTab(apis.ana, "team");
  for (const row of team.groups.flatMap((g) => g.rows)) {
    if (!row.id || row.archived) continue;
    if (row.viewer.state === "installed") {
      await ok(await apis.ana.delete(`/api/v1/skills/${row.id}/install`), `uninstall ${row.name}`);
    }
    await stopAndArchive(row.id, row.name);
  }
  // Personal skills: their grants first (a skill someone else holds cannot be deleted), then the skill.
  for (const who of ["ana", "lia", "mia", "sam", "nora"] as const) {
    const api = apis[who];
    const mine = await listTab(api, "mine");
    const own = mine.groups
      .flatMap((g) => g.rows)
      .filter((r) => r.id && r.scope.kind === "personal" && r.owner?.id === ids[who]);
    for (const row of own) {
      const grants = await json<Array<{ id: string }>>(
        await api.get(`/api/v1/skills/${row.id}/grants`),
        `grants of ${row.name}`,
      );
      for (const g of grants) {
        await ok(await api.delete(`/api/v1/skills/${row.id}/grants/${g.id}`), `ungrant ${row.name}`);
      }
      await ok(await api.delete(`/api/v1/skills/${row.id}`), `delete ${row.name}`);
    }
  }
  // Sam's company skills: rules stopped, then archived (a company skill is never deleted).
  const company = await listTab(apis.sam, "company");
  for (const row of company.groups.flatMap((g) => g.rows)) {
    if (!row.id || row.owner?.id !== ids.sam || row.archived) continue;
    await stopAndArchive(row.id, row.name);
  }
}

// ---------------------------------------------------------------- page helpers

/** Console errors and uncaught exceptions of a page (every journey ends with none). */
function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

const groupOf = (page: Page, key: string) =>
  page.locator(`[data-testid="skills-group"][data-group="${key}"]`);
/** The five tab triggers and their words (UI-SPEC § 1.2). */
const TAB_TRIGGERS = {
  "skills-tab-mine": "My skills",
  "skills-tab-shared": "Shared with me",
  "skills-tab-team": "Team",
  "skills-tab-company": "Company",
  "skills-tab-explore": "Explore",
} as const;

/** A group's own heading ("Yours · 3"), not a heading inside it (the empty state's title). */
const headingOf = (group: Locator) => group.locator(":scope > h2");
const rowOf = (scope: Page | Locator, id: string) =>
  scope.locator(`[data-testid="skill-row"][data-skill-id="${id}"]`);
const builtinRow = (scope: Page | Locator) =>
  scope.locator('[data-testid="skill-row"][data-scope="builtin"]').filter({ hasText: "About Tandem" });

async function expectRow(scope: Page | Locator, id: string, state: string, kind: string): Promise<Locator> {
  const row = rowOf(scope, id);
  await expect(row).toBeVisible(WAIT);
  await expect(row).toHaveAttribute("data-state", state);
  await expect(row).toHaveAttribute("data-scope", kind);
  return row;
}

/** Clicks a tab trigger and waits for its URL and the tab's first group. */
async function goTab(page: Page, tab: SkillListTab): Promise<void> {
  await page.getByTestId(`skills-tab-${tab}`).click();
  // My skills is the default tab: its URL carries no `tab` (skillsListHref); every other tab is `?tab=<key>`.
  await expect(page).toHaveURL(tab === "mine" ? `${BASE_URL}/skills` : new RegExp(`[?&]tab=${tab}(&|$)`));
  await expect(page.getByTestId("skills-group").first()).toBeVisible(WAIT);
}

/** The `nav-<id>` entries of the main nav in order (badges and dots excluded). */
async function navOrder(nav: Locator): Promise<string[]> {
  return nav
    .locator('[data-testid^="nav-"]')
    .evaluateAll((els) =>
      els
        .map((e) => e.getAttribute("data-testid") ?? "")
        .filter((id) => /^nav-[a-z-]+$/.test(id) && !/-(count|needs-you)$/.test(id)),
    );
}

/** The main nav: the rail at 1440, the drawer (opened through `mobile-nav-trigger`) at 390. */
async function mainNav(page: Page, mobile: boolean): Promise<Locator> {
  if (!mobile) return page.locator('nav[aria-label="Main"]').filter({ visible: true }).first();
  await page.getByTestId("mobile-nav-trigger").click();
  const drawer = page.locator('[data-mobile-nav] nav[aria-label="Main"]');
  await expect(drawer).toBeVisible();
  return drawer;
}

async function signedIn(browser: Browser, who: Actor, project: string) {
  const opened = await openAs(browser, who, project);
  return { ...opened, errors: watchConsole(opened.page) };
}

async function closeAll(context: BrowserContext, errors: string[]): Promise<void> {
  await context.close();
  expect(errors, "console errors").toEqual([]);
}

// ---------------------------------------------------------------- the world

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixtures argument before testInfo
test.beforeAll(async ({}, info) => {
  info.setTimeout(300_000);
  const tag = info.project.name === "mobile" ? "390" : "1440";
  const run = Date.now().toString(36);
  admin = await apiAs(ADMIN);
  const ids: Record<Who, string> = {
    sam: await ensureMember(admin, SAM, "admin"),
    lia: await ensureMember(admin, LIA, "lead"),
    ana: await ensureMember(admin, ANA, "standard"),
    mia: await ensureMember(admin, MIA, "standard"),
    nora: await ensureMember(admin, NORA, "standard"),
  };
  apis = {
    sam: await apiAs(SAM),
    lia: await apiAs(LIA),
    ana: await apiAs(ANA),
    mia: await apiAs(MIA),
    nora: await apiAs(NORA),
  };
  world = { tag, ids } as World;
  await setMiaSkills(true);
  await tearDown(ids);

  const names = { sales: `Sales ${tag}`, support: `Support ${tag}`, atlas: `Atlas ${tag}` };
  const sales = await unitOf("department", names.sales, null, [
    { userId: ids.ana, role: "member" },
    { userId: ids.mia, role: "member" },
    { userId: ids.lia, role: "lead" },
  ]);
  const support = await unitOf("team", names.support, sales, [{ userId: ids.ana, role: "member" }]);
  const atlas = await unitOf("project", names.atlas, sales, [{ userId: ids.ana, role: "member" }]);

  const seed = (api: APIRequestContext, name: string, title: string, description: string) =>
    seedPersonalSkill(api, { name, title, description, body: `# ${title}\n\n${description}\n` });

  // Ana's own: one imported (outside content), one shared with Mia, one hidden by Sales' required Report writer.
  await ageImports(ids.ana);
  const supplier = await importThroughApi(
    apis.ana,
    skillArchive(
      [
        {
          name: "supplier-emails",
          files: [
            {
              path: "SKILL.md",
              data: skillMdText(
                {
                  name: "supplier-emails",
                  description: "Drafts replies to supplier emails in the house tone.",
                },
                "# Supplier emails\n\nAnswer suppliers briefly, name the order number and the next step.\n",
              ),
            },
          ],
        },
      ],
      "folder",
      "supplier-emails.zip",
    ),
  );
  const weekly = await seed(apis.ana, "weekly-report", "Weekly report", "Writes the Friday team report.");
  await shareWith(apis.ana, weekly.skillId, ids.mia);
  const anaReport = await seed(
    apis.ana,
    `report-writer-${run}`,
    "Report writer",
    "Ana's own way of writing reports.",
  );

  // Sales (Lia leads it): Report writer published and required there, so Ana's own one is hidden.
  const liaReport = await seed(
    apis.lia,
    `report-writer-${run}`,
    "Report writer",
    "How Sales writes customer reports.",
  );
  await publishSkill(apis.lia, apis.sam, liaReport.skillId, { kind: "unit", unitId: sales });
  await requireSkill(apis.lia, liaReport.skillId, { kind: "unit", unitId: sales });

  // Support's skill, installed by Ana; the Atlas project's skill (not installed).
  const triage = await seed(
    apis.sam,
    `ticket-triage-${run}`,
    "Ticket triage",
    "Sorts new tickets by urgency.",
  );
  await publishSkill(apis.sam, admin, triage.skillId, { kind: "unit", unitId: support });
  await ok(
    await apis.ana.post(`/api/v1/skills/${triage.skillId}/install`, { data: {} }),
    "Ana installs triage",
  );
  const atlasSkill = await seed(
    apis.sam,
    `atlas-glossary-${run}`,
    "Atlas glossary",
    "The Atlas project's terms.",
  );
  await publishSkill(apis.sam, admin, atlasSkill.skillId, { kind: "project", unitId: atlas });

  // Company: Brand voice published and required for everyone; Style guide published, installed by nobody.
  const brand = await seed(
    apis.sam,
    `brand-voice-${run}`,
    "Brand voice",
    "How the company sounds in writing.",
  );
  await publishSkill(apis.sam, admin, brand.skillId, { kind: "company" });
  await requireSkill(apis.sam, brand.skillId, { kind: "company" });
  const style = await seed(apis.sam, `style-guide-${run}`, "Style guide", "Spelling, numbers and dates.");
  await publishSkill(apis.sam, admin, style.skillId, { kind: "company" });

  // Shared with Ana: Lia's Pipeline notes (an open offer) and Mia's Meeting notes (rejected).
  const pipeline = await seed(apis.lia, "pipeline-notes", "Pipeline notes", "Keeps the pipeline notes tidy.");
  await shareWith(apis.lia, pipeline.skillId, ids.ana);
  const meeting = await seed(apis.mia, "meeting-notes", "Meeting notes", "Turns a meeting into notes.");
  await shareWith(apis.mia, meeting.skillId, ids.ana);
  await ok(
    await apis.ana.post(`/api/v1/skill-offers/${meeting.skillId}/reject`),
    "Ana rejects Meeting notes",
  );

  world = {
    tag,
    ids,
    units: { sales, support, atlas },
    names,
    skills: {
      supplier,
      weekly: weekly.skillId,
      anaReport: anaReport.skillId,
      liaReport: liaReport.skillId,
      triage: triage.skillId,
      atlas: atlasSkill.skillId,
      brand: brand.skillId,
      style: style.skillId,
      pipeline: pipeline.skillId,
      meeting: meeting.skillId,
    },
  };
});

// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixtures argument before testInfo
test.afterAll(async ({}, info) => {
  info.setTimeout(120_000);
  if (!world?.ids) return;
  try {
    await setMiaSkills(true);
    await tearDown(world.ids);
  } finally {
    for (const api of Object.values(apis ?? {})) await api.dispose();
    await admin?.dispose();
  }
});

// ---------------------------------------------------------------- journeys

test("nav: Skills leads Tools in the rail and in the phone drawer, and opens /skills", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const mobile = info.project.name === "mobile";
  const { context, page, errors } = await signedIn(browser, ANA, info.project.name);
  try {
    const nav = await mainNav(page, mobile);
    const order = await navOrder(nav);
    expect(order, "the nav lists Agent").toContain("nav-agent");
    const tools = nav.getByTestId("workspace-tools");
    expect(
      order.filter((id) => !["nav-chat", "nav-agent", "nav-work-zone", "nav-mini-apps"].includes(id))[0],
    ).toBe("nav-skills");
    await tools.click();
    await expect(nav.getByTestId("nav-skills")).toHaveCount(0);
    await expect(nav.getByTestId("nav-agent")).toBeVisible();
    await tools.click();
    await expect(nav.getByTestId("nav-skills")).toHaveAttribute("href", "/skills");
    await reviewScreen(page, "0727-nav-skills", {
      touch: mobile ? '[data-mobile-nav] nav[aria-label="Main"]' : false,
    });
    await nav.getByTestId("nav-skills").click();
    await expect(page).toHaveURL(`${BASE_URL}/skills`);
    await expect(page.getByTestId("skills-page")).toBeVisible(WAIT);
  } finally {
    await closeAll(context, errors);
  }
});

test("tabs: the five tabs switch ?tab= and show their groups, states and scopes", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const { context, page, errors } = await signedIn(browser, ANA, info.project.name);
  const s = world.skills;
  const touch = '[data-testid="skills-page"]';
  try {
    await openSkills(page);
    await expect(page.getByTestId("skills-tab-mine")).toHaveAttribute("aria-selected", "true");
    for (const [testId, label] of Object.entries(TAB_TRIGGERS)) {
      await expect(page.getByTestId(testId)).toContainText(label);
    }

    // My skills: Yours (three, one hidden) and In use (required, installed, built in), as the API lists them.
    const mine = await listTab(apis.ana, "mine");
    const inUseRows = mine.groups.find((g) => g.key === "in_use")?.rows ?? [];
    const yours = groupOf(page, "yours");
    await expect(headingOf(yours)).toHaveText("Yours · 3");
    const supplier = await expectRow(yours, s.supplier, "installed", "personal");
    await expect(
      supplier.getByRole("link", { name: /^Supplier emails, personal, by you.*outside content/ }),
    ).toBeVisible();
    const weekly = await expectRow(yours, s.weekly, "installed", "personal");
    await expect(weekly).toContainText("by you · Shared with 1");
    const hidden = await expectRow(yours, s.anaReport, "hidden", "personal");
    await expect(hidden.getByTestId("skill-hidden-by")).toHaveText(
      `Hidden by «Report writer» (required by ${world.names.sales})`,
    );
    await expect(
      hidden.getByTestId("skill-hidden-by").getByRole("link", { name: "Report writer" }),
    ).toHaveAttribute("href", `/skills/${s.liaReport}`);
    const inUse = groupOf(page, "in_use");
    await expect(headingOf(inUse)).toHaveText(`In use · ${inUseRows.length}`);
    await expect(inUse.getByTestId("skill-row")).toHaveCount(inUseRows.length);
    await expectRow(inUse, s.liaReport, "required", "team");
    await expectRow(inUse, s.brand, "required", "company");
    await expectRow(inUse, s.triage, "installed", "team");
    await expect(builtinRow(inUse)).toHaveAttribute("data-state", "builtin");
    await reviewScreen(page, "0727-skills-mine", { touch });

    // Shared with me: the trigger names the open offer; Offers has Install / Reject, the rejected one says so.
    await expect(page.getByTestId("skills-tab-shared")).toHaveAccessibleName("Shared with me, 1 offer");
    await goTab(page, "shared");
    const offers = groupOf(page, "offers");
    await expect(headingOf(offers)).toHaveText("Offers · 1");
    const offered = await expectRow(offers, s.pipeline, "none", "personal");
    await expect(offered).toContainText("Shared by Lia Park");
    await expect(offered.getByTestId("skill-offer-install")).toHaveAccessibleName("Install Pipeline notes");
    await expect(offered.getByTestId("skill-offer-reject")).toHaveAccessibleName("Reject Pipeline notes");
    const shared = groupOf(page, "shared");
    await expect(headingOf(shared)).toHaveText("Shared with you · 1");
    const rejected = await expectRow(shared, s.meeting, "none", "personal");
    await expect(rejected).toContainText("You rejected this");
    await expect(rejected.getByTestId("skill-offer-install")).toHaveCount(0);
    await reviewScreen(page, "0727-skills-shared", { touch });

    // Team: one group per unit (department, then team, projects last), each headed by the unit's name.
    await goTab(page, "team");
    const unitGroups = await page
      .getByTestId("skills-group")
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-group")));
    expect(unitGroups).toEqual([
      `unit:${world.units.sales}`,
      `unit:${world.units.support}`,
      `unit:${world.units.atlas}`,
    ]);
    const salesGroup = groupOf(page, `unit:${world.units.sales}`);
    await expect(headingOf(salesGroup)).toHaveText(`${world.names.sales} · 1`);
    await expectRow(salesGroup, s.liaReport, "required", "team");
    const supportGroup = groupOf(page, `unit:${world.units.support}`);
    await expect(headingOf(supportGroup)).toHaveText(`${world.names.support} · 1`);
    await expectRow(supportGroup, s.triage, "installed", "team");
    const atlasGroup = groupOf(page, `unit:${world.units.atlas}`);
    await expect(headingOf(atlasGroup)).toHaveText(`${world.names.atlas} · 1`);
    await expectRow(atlasGroup, s.atlas, "none", "project");
    await reviewScreen(page, "0727-skills-team", { touch });

    // Company: the required Brand voice before Style guide. Other specs publish company skills into the same
    // organization, so the count and the order are the API's for Ana now, never a fixed number.
    await goTab(page, "company");
    const companyRows =
      (await listTab(apis.ana, "company")).groups.find((g) => g.key === "company")?.rows ?? [];
    const companyIds = companyRows.map((r) => r.id);
    expect(companyIds, "the API lists both company skills").toEqual(
      expect.arrayContaining([s.brand, s.style]),
    );
    expect(companyIds.indexOf(s.brand), "required Brand voice before Style guide").toBeLessThan(
      companyIds.indexOf(s.style),
    );
    const company = groupOf(page, "company");
    await expect(headingOf(company)).toHaveText(`Company · ${companyRows.length}`);
    await expect(company.getByTestId("skill-row")).toHaveCount(companyRows.length);
    await expectRow(company, s.brand, "required", "company");
    await expectRow(company, s.style, "none", "company");
    expect(
      await company
        .getByTestId("skill-row")
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-skill-id"))),
      "the rows in the API's order",
    ).toEqual(companyIds);
    await reviewScreen(page, "0727-skills-company", { touch });

    // Explore: what she can use and hasn't installed, then Built in.
    await goTab(page, "explore");
    const explore = await listTab(apis.ana, "explore");
    const available = groupOf(page, "available");
    const availableRows = explore.groups.find((g) => g.key === "available")?.rows ?? [];
    await expect(headingOf(available)).toHaveText(`Available to you · ${availableRows.length}`);
    await expectRow(available, s.style, "none", "company");
    await expectRow(available, s.atlas, "none", "project");
    await expect(rowOf(available, s.brand)).toHaveCount(0);
    await expect(rowOf(available, s.triage)).toHaveCount(0);
    const builtin = groupOf(page, "builtin");
    await expect(headingOf(builtin)).toContainText("Built in · ");
    await expect(builtinRow(builtin)).toHaveAttribute("data-state", "builtin");
    await reviewScreen(page, "0727-skills-explore", { touch });

    // Back to My skills through its trigger.
    await goTab(page, "mine");
    await expect(groupOf(page, "yours")).toBeVisible();
  } finally {
    await closeAll(context, errors);
  }
});

test("search: a query filters the tab and states the count; no match says so and hides the groups", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const { context, page, errors } = await signedIn(browser, ANA, info.project.name);
  try {
    await openSkills(page, "mine");
    await expect(groupOf(page, "yours")).toBeVisible(WAIT);
    const status = page.getByTestId("skills-page").getByRole("status");
    const search = page.getByTestId("skills-search");
    await search.fill("supplier");
    await expect(page.getByTestId("skill-row")).toHaveCount(1, WAIT);
    await expect(rowOf(page, world.skills.supplier)).toBeVisible();
    await expect(status).toHaveText("1 skill");
    await reviewScreen(page, "0727-skills-search", { touch: '[data-testid="skills-page"]' });
    await search.fill("zzzz");
    await expect(status).toHaveText("No skills match “zzzz”.", WAIT);
    await expect(page.getByTestId("skills-group")).toHaveCount(0);
    await search.fill("");
    await expect(groupOf(page, "yours")).toBeVisible(WAIT);
    await expect(status).toHaveText("");
  } finally {
    await closeAll(context, errors);
  }
});

test("empty: a new member sees the empty Yours with New skill and Explore; In use still lists About OCW and Brand voice", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const { context, page, errors } = await signedIn(browser, NORA, info.project.name);
  try {
    await openSkills(page);
    const yours = groupOf(page, "yours");
    await expect(headingOf(yours)).toHaveText("Yours · 0", WAIT);
    await expect(yours).toContainText("No skills of your own yet");
    await expect(yours.getByRole("button", { name: "New skill" })).toBeVisible();
    const explore = yours.getByRole("button", { name: "Explore" });
    await expect(explore).toBeVisible();
    const inUse = groupOf(page, "in_use");
    await expect(builtinRow(inUse)).toHaveAttribute("data-state", "builtin");
    await expectRow(inUse, world.skills.brand, "required", "company");
    await reviewScreen(page, "0727-skills-mine-empty", { touch: '[data-testid="skills-page"]' });
    await explore.click();
    await expect(page).toHaveURL(/[?&]tab=explore(&|$)/);
    await expect(groupOf(page, "available")).toBeVisible(WAIT);
  } finally {
    await closeAll(context, errors);
  }
});

test("module off: with Skills turned off for Mia the nav entry is gone and /skills explains it in place", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const mobile = info.project.name === "mobile";
  await setMiaSkills(false);
  try {
    const { context, page, errors } = await signedIn(browser, MIA, info.project.name);
    try {
      const nav = await mainNav(page, mobile);
      await expect(nav.getByTestId("nav-agent")).toBeVisible(WAIT);
      await expect(nav.getByTestId("nav-skills")).toHaveCount(0);
      if (mobile) await page.keyboard.press("Escape");
      await page.goto(`${BASE_URL}/skills`);
      const off = page.getByTestId("module-off");
      await expect(off).toBeVisible(WAIT);
      await expect(off).toHaveAttribute("data-module", "skills");
      await expect(off).toContainText("Skills is turned off for you");
      await expect(off.getByRole("link", { name: "Go to Chat" })).toBeVisible();
      await expect(page.getByTestId("skills-page")).toHaveCount(0);
      await reviewScreen(page, "0727-skills-module-off", { touch: '[data-testid="module-off"]' });
    } finally {
      await closeAll(context, errors);
    }
  } finally {
    await setMiaSkills(true);
  }
});
