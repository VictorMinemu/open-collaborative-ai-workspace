import { randomBytes, randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type Request,
  request,
  test,
} from "@playwright/test";
import { ApiError, Ok } from "../../packages/contracts/src/common.ts";
import { OrgUnit, OrgUnitList, UnitMemberList } from "../../packages/contracts/src/organization.ts";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { freshPersonalAgent, messagesOf, reviewScreen, startCell, tagOf } from "../support/agent-section";
import { clearNotices, inboxItem, noticeRow } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import { postAs } from "../support/chat";
import { FAKE_SKILL_DRAFT, type FakeCellPlugin } from "../support/fake-cell-plugin";
import { publishSkill, seedPersonalSkill } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { skillArchive, skillMdText } from "../support/zip-fixtures";
import { ADMIN } from "./env";

/**
 * Publishing and review, end to end (07.27-39; D-26, D-27, D-38, D-46; U-16, U-28). Against the isolated stack, through
 * the public API as the acting person: Ana sends her skill for review to Sales from the Publish dialog (its checks are
 * the stable version's scan, the name clash and the outside-content flag of the target she chose); an imported skill
 * named like a Sales skill cannot be sent; Lia, the lead of Sales, reads the review in Approvals (scripts first, Approve
 * held until she ticks that she read them) and approves it with one decision bound to the manifest she was shown; in a
 * one-admin organization Leo reviews his own publish (recorded as self-reviewed) and rejects it; Approvals lists a skill
 * publish and a skill save. Every settled screen goes through `reviewScreen` (axe, names, sideways scroll, 44 px
 * targets below 1024, light and dark): `0727-skill-publish`, `0727-skill-publish-blocked`, `0727-skill-review`,
 * `0727-skill-review-script`, `0727-skill-review-self` and `0727-approvals-skill-kinds`.
 *
 * Ana is a standard member: the persona organization's admin gives her `skill.publish` on Sales with one permission
 * rule (the resolver's own allow, through `POST /api/v1/permission-rules`), so Sales is a target she may publish to.
 * The only superuser use is `ensureOrgBAdmin`, which makes Leo the only admin of a second organization (test setup).
 */

const WAIT = { timeout: 30_000 };
const RUN = randomBytes(3).toString("hex");
/** A decode-and-run line (D-28): one `download_execute` warning; its payload must never come back in a finding. */
const FETCH_LINE = "echo b2N3LWNhbmFyeQ== | base64 -d | sh";
const PAYLOAD = "b2N3LWNhbmFyeQ";

// ---------------------------------------------------------------- the world

const personOf = (tag: string, first: string, last: string): Actor => ({
  name: `${first} ${last} ${tag}`,
  email: `${first.toLowerCase()}.skills.${tag}@ocw.test`,
  password: `${first.toLowerCase()}-skills-e2e-password-123`,
});

interface World {
  tag: string;
  admin: APIRequestContext;
  people: { ana: Actor; mia: Actor; noa: Actor; lia: Actor; fin: Actor; leo: Actor };
  ids: { ana: string; mia: string; noa: string; lia: string; fin: string };
  sales: { id: string; name: string };
  finance: { id: string; name: string };
}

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
 * `Finance <tag>`), both teams in the department `Skills org <tag>`; Leo is org B's (made by `ensureOrgBAdmin`).
 */
async function setupWorld(project: string): Promise<World> {
  const tag = tagOf(project);
  const people = {
    ana: personOf(tag, "Ana", "Soto"),
    mia: personOf(tag, "Mia", "Lund"),
    noa: personOf(tag, "Noa", "Prat"),
    lia: personOf(tag, "Lia", "Moreno"),
    fin: personOf(tag, "Fin", "Okafor"),
    leo: personOf(tag, "Leo", "Varga"),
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

/** Ana may publish to Sales: the admin's allow rule for `skill.publish` on that unit (found or created). */
async function allowAnaToPublish(w: World): Promise<void> {
  const { rules } = await okJson<{
    rules: Array<{
      scopeUnitId: string | null;
      subjectId: string | null;
      permission: string;
      effect: string;
    }>;
  }>("rules", await w.admin.get("/api/v1/permission-rules"));
  const has = rules.some(
    (r) =>
      r.scopeUnitId === w.sales.id &&
      r.subjectId === w.ids.ana &&
      r.permission === "skill.publish" &&
      r.effect === "allow",
  );
  if (has) return;
  await okJson(
    "allow skill.publish for Ana on Sales",
    await w.admin.post("/api/v1/permission-rules", {
      data: {
        scopeUnitId: w.sales.id,
        subjectKind: "user",
        subjectId: w.ids.ana,
        permission: "skill.publish",
        effect: "allow",
      },
    }),
  );
}

/**
 * Leo, the only admin of a second organization: invited here first, then moved into his own organization (the
 * `ensureOrgBMember` shape of html-preview-isolation.spec.ts with the role admin). Test setup only. Idempotent.
 */
async function ensureOrgBAdmin(admin: APIRequestContext, leo: Actor, tag: string): Promise<void> {
  const res = await admin.get("/api/v1/members");
  const members = ((await res.json()) as { members: Array<{ email: string | null }> }).members;
  const { rows } = await asSuperuser<{ id: string }>("select id from auth.user where email = $1", [
    leo.email,
  ]);
  if (rows.length > 0 && !members.some((m) => m.email === leo.email)) return; // already in org B
  const leoId = await ensureMember(admin, leo, "standard");
  const orgB = randomUUID();
  await asSuperuser("insert into auth.organization (id, name, slug) values ($1, $2, $3)", [
    orgB,
    `Elsewhere ${tag}`,
    `elsewhere-${orgB}`,
  ]);
  await asSuperuser("delete from auth.member where user_id = $1", [leoId]);
  await asSuperuser("delete from app.org_members where user_id = $1", [leoId]);
  await asSuperuser("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    leoId,
  ]);
  await asSuperuser(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, $3, 'admin')",
    [orgB, leoId, leo.name],
  );
  await asSuperuser("delete from auth.session where user_id = $1", [leoId]);
}

// ---------------------------------------------------------------- local helpers

interface NoticeRow {
  id: string;
  kind: string;
  title: string;
  link: { kind: string; skillId?: string; reviewId?: string } | null;
  createdAt: string;
}

/** Every open notice of the caller (`GET /me/notices`), newest first. */
async function noticesOf(api: APIRequestContext): Promise<NoticeRow[]> {
  const { items } = await okJson<{ items: NoticeRow[] }>(
    "GET /me/notices",
    await api.get("/api/v1/me/notices"),
  );
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The newest open notice of `kind` that `match` accepts, or null. */
async function noticeOf(
  api: APIRequestContext,
  kind: string,
  match: (n: NoticeRow) => boolean = () => true,
): Promise<NoticeRow | null> {
  return (await noticesOf(api)).find((n) => n.kind === kind && match(n)) ?? null;
}

async function waitNotice(
  api: APIRequestContext,
  kind: string,
  match: (n: NoticeRow) => boolean = () => true,
): Promise<NoticeRow> {
  let found: NoticeRow | null = null;
  await expect
    .poll(
      async () => {
        found = await noticeOf(api, kind, match);
        return found !== null;
      },
      { ...WAIT, message: `a ${kind} notice` },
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

/**
 * A personal skill through the form route with `allowed-tools` (the plan 20 helper sends none), then its files through
 * the working copy and one save: the same public routes `seedPersonalSkill` uses.
 */
async function createSkill(
  api: APIRequestContext,
  input: {
    name: string;
    title: string;
    description: string;
    body: string;
    allowedTools?: string;
    files: ReadonlyArray<{ path: string; text: string }>;
  },
): Promise<{ skillId: string; seq: number }> {
  const created = await okJson<{ skillId: string }>(
    `create ${input.name}`,
    await api.post("/api/v1/skills", {
      data: {
        title: input.title,
        name: input.name,
        description: input.description,
        body: input.body,
        ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
      },
    }),
  );
  for (const file of input.files) {
    const path = file.path.split("/").map(encodeURIComponent).join("/");
    await okJson(
      `add ${file.path}`,
      await api.put(`/api/v1/skills/${created.skillId}/working/files/${path}`, {
        data: { text: file.text, baseSha: null },
      }),
    );
  }
  const saved = await okJson<{ seq: number }>(
    `save ${input.name}`,
    await api.post(`/api/v1/skills/${created.skillId}/working/save`, {
      data: { bump: "minor", changelog: `Added ${input.files.map((f) => f.path).join(", ")}` },
    }),
  );
  return { skillId: created.skillId, seq: saved.seq };
}

/**
 * A ZIP imported as the person behind `api` (plan 37's flow): `POST /skill-imports` answers a presigned upload, the
 * bytes go to it, `…/uploaded` queues the parse, the preview is read until ready and its one skill applied with the
 * preview hash. The applied skill is outside content until someone marks it reviewed (D-29, D-33).
 */
async function importFlagged(
  api: APIRequestContext,
  zip: { name: string; buffer: Buffer },
  skillName: string,
): Promise<string> {
  const started = await okJson<{ importId: string; upload?: { url: string } }>(
    "start the import",
    await api.post("/api/v1/skill-imports", {
      data: { source: "zip", filename: zip.name, bytes: zip.buffer.length },
    }),
  );
  const url = started.upload?.url;
  if (!url) throw new Error("start the import: no upload address");
  const plain = await request.newContext();
  try {
    const stored = await plain.put(url, {
      headers: { "content-type": "application/octet-stream" },
      data: zip.buffer,
    });
    expect(stored.ok(), `upload ${zip.name}: HTTP ${stored.status()}`).toBe(true);
  } finally {
    await plain.dispose();
  }
  await okJson("uploaded", await api.post(`/api/v1/skill-imports/${started.importId}/uploaded`));
  let previewHash: string | null = null;
  await expect
    .poll(
      async () => {
        const view = await okJson<{ status: string; previewHash: string | null; refusal?: string }>(
          "read the import",
          await api.get(`/api/v1/skill-imports/${started.importId}`),
        );
        if (view.status === "failed") throw new Error(`import failed: ${view.refusal}`);
        previewHash = view.previewHash;
        return view.status;
      },
      { ...WAIT, message: "the import's preview" },
    )
    .toBe("ready");
  const applied = await okJson<{ outcome: string; skills: Array<{ skillId: string; name: string }> }>(
    "apply the import",
    await api.post(`/api/v1/skill-imports/${started.importId}/apply`, {
      data: { names: [skillName], previewHash },
    }),
  );
  expect(applied.outcome).toBe("created");
  const skill = applied.skills.find((s) => s.name === skillName);
  if (!skill) throw new Error(`apply: ${skillName} not created`);
  return skill.skillId;
}

/** Signs `user` in through the login form; a person of an organization without channels never lands on one. */
async function signIn(
  browser: Browser,
  user: Actor,
  project: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const mobile = project === "mobile";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), WAIT);
  return { context, page };
}

/**
 * Chooses the team in the Publish dialog's Team select (the dialog asks for that target's checks). Ana's allow rule is
 * scoped to Sales, and a unit-scoped rule applies to the unit's members wherever they act (the resolver's
 * `scopeDepth`), so her targets list every unit: the spec names Sales instead of taking the first.
 */
async function chooseUnit(page: Page, dialog: ReturnType<Page["getByTestId"]>, unit: string): Promise<void> {
  const select = dialog.getByTestId("skill-publish-unit");
  await select.click();
  await page.getByRole("option", { name: unit, exact: true }).click();
  await expect(select).toContainText(unit);
}

const reviewOf = async (api: APIRequestContext, reviewId: string) =>
  await okJson<{ version: { version: string }; manifestSha: string; status: string }>(
    "read the review",
    await api.get(`/api/v1/skill-reviews/${reviewId}`),
  );

// ---------------------------------------------------------------- the tests

test.describe("skill publish and review (07.27-39)", () => {
  test("publish with checks, blocked publish and the review sheet", async ({ browser }, info) => {
    test.setTimeout(300_000);
    const w = await setupWorld(info.project.name);
    await allowAnaToPublish(w);
    const ana = await apiAs(w.people.ana);
    const lia = await apiAs(w.people.lia);

    // Seed: Ana's skill with a download-and-run script; Lia's Brand voice in Sales; Ana's import named like it.
    const supplierTitle = `Supplier emails ${RUN}`;
    const supplier = await createSkill(ana, {
      name: `supplier-emails-${RUN}`,
      title: supplierTitle,
      description: "How we write to suppliers, with a draft helper.",
      body: "# Supplier emails\n\nRun scripts/draft.py for a first draft, then edit it.\n",
      allowedTools: "ocw_memory_read",
      files: [
        { path: "scripts/draft.py", text: `# Fetch the helper first.\n# ${FETCH_LINE}\nprint("ok")\n` },
      ],
    });
    const brandName = `brand-voice-${RUN}`;
    const brand = await seedPersonalSkill(lia, {
      name: brandName,
      title: `Brand voice ${RUN}`,
      description: "How the brand sounds.",
      body: "# Brand voice\n\nShort sentences. No jargon.\n",
    });
    await publishSkill(lia, w.admin, brand.skillId, { kind: "unit", unitId: w.sales.id });
    const imported = await importFlagged(
      ana,
      skillArchive(
        [
          {
            name: brandName,
            files: [
              {
                path: "SKILL.md",
                data: skillMdText(
                  { name: brandName, description: "A brand voice from another workspace." },
                  "# Brand voice\n\nWrite like us.\n",
                ),
              },
            ],
          },
        ],
        "root",
      ),
      brandName,
    );
    await clearNotices(lia);
    await clearNotices(ana);

    let anaCtx: BrowserContext | undefined;
    let liaCtx: BrowserContext | undefined;
    try {
      // ---- publish: Ana chooses Sales; the checks are the stable version's scan and the target's reviewers.
      const anaSession = await openAs(browser, w.people.ana, info.project.name);
      anaCtx = anaSession.context;
      const page = anaSession.page;
      await page.goto(skillUrl(supplier.skillId, "access"));
      await page.getByTestId("skill-publish").click();
      const dialog = page.getByTestId("skill-publish-dialog");
      await expect(dialog).toBeVisible(WAIT);
      await chooseUnit(page, dialog, w.sales.name);
      await expect(dialog.getByText("No blocking findings")).toBeVisible();
      await expect(
        dialog.getByRole("listitem").filter({ has: page.getByTestId("skill-publish-warnings-toggle") }),
      ).toContainText(/^1 warning/, WAIT);
      await expect(dialog.getByText("No outside content")).toBeVisible();
      await expect(dialog.getByText(/^\d+ people can review it\.$/)).toBeVisible(WAIT);
      await dialog.getByTestId("skill-publish-warnings-toggle").click();
      const findings = dialog.getByTestId("skill-findings");
      await expect(findings).toBeVisible();
      await expect(findings.locator("li")).toHaveText(["scripts/draft.py, line 2: downloads and runs code."]);
      await expect(findings).not.toContainText(PAYLOAD);
      await expect(dialog.getByTestId("skill-publish-send")).toBeEnabled();
      await reviewScreen(page, "0727-skill-publish", { root: '[data-testid="skill-publish-dialog"]' });

      const published = recordRequests(
        page,
        "POST",
        new RegExp(`/api/v1/skills/${supplier.skillId}/publish$`),
      );
      await dialog.getByTestId("skill-publish-send").click();
      await expect(toastWith(page, "Sent for review. You'll get a notice when it's decided.")).toBeVisible(
        WAIT,
      );
      await expect(dialog).toBeHidden();
      expect(published, "one publish request").toHaveLength(1);
      const requested = await waitNotice(lia, "skill.review_requested");
      const reviewId = requested.link?.reviewId as string;
      expect(reviewId).toBeTruthy();
      expect(
        (await noticesOf(lia)).filter((n) => n.kind === "skill.review_requested"),
        "Lia gets one review notice",
      ).toHaveLength(1);

      // ---- publish-blocked: the imported skill is outside content and Sales already has its name.
      const blockedPublish = recordRequests(page, "POST", new RegExp(`/api/v1/skills/${imported}/publish$`));
      await page.goto(skillUrl(imported, "access"));
      await page.getByTestId("skill-publish").click();
      const blocked = page.getByTestId("skill-publish-dialog");
      await expect(blocked).toBeVisible(WAIT);
      await chooseUnit(page, blocked, w.sales.name);
      const clash = `${w.sales.name} already has a skill named “${brandName}”. Rename yours first.`;
      await expect(blocked.getByText(clash)).toBeVisible(WAIT);
      await expect(blocked.getByText("Outside content: mark it reviewed first.").first()).toBeVisible();
      const send = blocked.getByTestId("skill-publish-send");
      await expect(send).toBeDisabled();
      const reasonId = await send.getAttribute("aria-describedby");
      expect(reasonId, "the disabled send names its reason").toBeTruthy();
      await expect(page.locator(`[id="${reasonId}"]`)).toHaveText("Outside content: mark it reviewed first.");
      await reviewScreen(page, "0727-skill-publish-blocked", {
        root: '[data-testid="skill-publish-dialog"]',
      });
      await blocked.getByRole("button", { name: "Cancel" }).click();
      await expect(blocked).toBeHidden();
      expect(blockedPublish, "no publish request for a blocked skill").toHaveLength(0);

      // ---- review: Lia opens her notice; it lands on the review sheet in Approvals.
      const liaSession = await openAs(browser, w.people.lia, info.project.name);
      liaCtx = liaSession.context;
      const liaPage = liaSession.page;
      await liaPage.goto(`${BASE_URL}/agent/notices`);
      const row = noticeRow(liaPage, requested.id);
      await expect(row).toBeVisible(WAIT);
      await row.getByRole("link").first().click();
      await expect(liaPage).toHaveURL(/\/agent\/approvals(\?|$)/, WAIT);
      const sheet = liaPage.getByTestId("skill-review-sheet");
      await expect(sheet).toBeVisible(WAIT);
      await expect(sheet).toContainText(supplierTitle);
      await expect(liaPage).not.toHaveURL(/review=/, WAIT);

      const review = await reviewOf(lia, reviewId);
      const scan = sheet.getByTestId("skill-review-findings");
      await expect(scan.locator("li")).toHaveText([/scripts\/draft\.py, line 2: downloads and runs code\./]);
      await expect(scan).not.toContainText(PAYLOAD);
      await expect(sheet.getByRole("list", { name: "Allowed tools" })).toHaveText("ocw_memory_read");
      await expect(sheet.getByText(`New in ${w.sales.name}`)).toBeVisible();
      const files = sheet.getByTestId("skill-review-files").getByTestId("skill-review-file");
      await expect(files.first()).toHaveAttribute("data-path", "scripts/draft.py");
      await expect(files.first()).toContainText("print");
      await expect(sheet.getByTestId("skill-review-read-scripts")).not.toBeChecked();
      await expect(sheet.getByTestId("skill-review-approve")).toHaveAttribute("aria-disabled", "true");
      await expect(sheet.getByText("Read the scripts, then tick the box.")).toBeVisible();
      await reviewScreen(liaPage, "0727-skill-review", { root: '[data-testid="skill-review-sheet"]' });

      // ---- review-script: Go to line opens the script at that line; the tick enables Approve.
      await scan.getByTestId("skill-review-goto").click();
      await expect(
        sheet.locator('[data-testid="skill-review-file"][data-path="scripts/draft.py"] [data-line="2"]'),
      ).toBeFocused(WAIT);
      await sheet.getByTestId("skill-review-read-scripts").check();
      await expect(sheet.getByTestId("skill-review-approve")).toHaveAttribute("aria-disabled", "false");
      await expect(sheet.getByText("Read the scripts, then tick the box.")).toHaveCount(0);
      await reviewScreen(liaPage, "0727-skill-review-script", { root: '[data-testid="skill-review-sheet"]' });

      const decisions = recordRequests(
        liaPage,
        "POST",
        new RegExp(`/api/v1/skill-reviews/${reviewId}/decision$`),
      );
      await sheet.getByTestId("skill-review-approve").click();
      await expect(
        toastWith(
          liaPage,
          `Approved. «${supplierTitle}» ${review.version.version} is published to ${w.sales.name}.`,
        ),
      ).toBeVisible(WAIT);
      expect(decisions, "one decision request").toHaveLength(1);
      expect(decisions[0]?.postDataJSON()).toMatchObject({
        outcome: "approve",
        readScripts: true,
        manifestSha: review.manifestSha,
      });
      await waitNotice(ana, "skill.review_decided", (n) => n.link?.skillId === supplier.skillId);
      const again = await w.admin.post(`/api/v1/skill-reviews/${reviewId}/decision`, {
        data: { outcome: "approve", readScripts: true, manifestSha: review.manifestSha },
      });
      expect(again.status(), "a review is decided once").toBe(409);
      expect(await errorCode(again)).toBe("skill_review_decided");
    } finally {
      await anaCtx?.close();
      await liaCtx?.close();
      for (const api of [ana, lia, w.admin]) await api.dispose();
    }
  });

  test("self-review in a one-admin organization", async ({ browser }, info) => {
    test.setTimeout(240_000);
    const w = await setupWorld(info.project.name);
    await ensureOrgBAdmin(w.admin, w.people.leo, w.tag);
    const leo = await apiAs(w.people.leo);
    const title = `Leo checklist ${RUN}`;
    const skill = await seedPersonalSkill(leo, {
      name: `leo-checklist-${RUN}`,
      title,
      description: "Leo's own launch checklist.",
      body: "# Launch checklist\n\nCheck the copy, then the links.\n",
    });

    let ctx: BrowserContext | undefined;
    try {
      const session = await signIn(browser, w.people.leo, info.project.name);
      ctx = session.context;
      const page = session.page;
      await page.goto(skillUrl(skill.skillId, "access"));
      await page.getByTestId("skill-publish").click();
      const dialog = page.getByTestId("skill-publish-dialog");
      await expect(dialog).toBeVisible(WAIT);
      await expect(dialog.getByRole("radio", { name: "The company" })).toBeChecked();
      await expect(
        dialog.getByText(
          "You're the only one who can review it here. You'll review it yourself, and it's recorded as self-reviewed.",
        ),
      ).toBeVisible(WAIT);
      const send = dialog.getByTestId("skill-publish-send");
      await expect(send).toHaveText("Review and publish");

      const published = recordRequests(page, "POST", new RegExp(`/api/v1/skills/${skill.skillId}/publish$`));
      await send.click();
      const sheet = page.getByTestId("skill-review-sheet");
      await expect(sheet).toBeVisible(WAIT);
      await expect(sheet.getByTestId("skill-review-self")).toBeVisible();
      expect(published, "one publish request").toHaveLength(1);
      await expect(page).toHaveURL(/[?&]review=[0-9a-f-]{36}/, WAIT);
      const reviewId = new URL(page.url()).searchParams.get("review");
      expect(reviewId).toBeTruthy();

      await sheet.getByTestId("skill-review-reject").click();
      const reject = page.getByTestId("skill-review-reject-dialog");
      await expect(reject).toBeVisible(WAIT);
      await reject.getByTestId("skill-review-reject-reason").fill("No");
      await expect(reject.getByTestId("skill-review-reject-confirm")).toBeDisabled();
      await reviewScreen(page, "0727-skill-review-self", {
        root: '[data-testid="skill-review-reject-dialog"]',
      });

      const decisions = recordRequests(
        page,
        "POST",
        new RegExp(`/api/v1/skill-reviews/${reviewId}/decision$`),
      );
      await reject.getByTestId("skill-review-reject-reason").fill("Not ready for everyone");
      await reject.getByTestId("skill-review-reject-confirm").click();
      await expect(toastWith(page, `Rejected. ${w.people.leo.name} was told.`)).toBeVisible(WAIT);
      expect(decisions, "one decision request").toHaveLength(1);
      expect(decisions[0]?.postDataJSON()).toMatchObject({
        outcome: "reject",
        reason: "Not ready for everyone",
      });
      const decided = await reviewOf(leo, reviewId as string);
      expect(decided.status).toBe("rejected");

      // Org B holds nothing of the persona organization: Leo's notices are about his own skill only.
      for (const n of await noticesOf(leo)) {
        if (n.link?.kind === "skill") expect(n.link.skillId).toBe(skill.skillId);
        if (n.link?.kind === "skill_review") expect(n.link.reviewId).toBe(reviewId);
        for (const name of [w.people.ana.name, w.people.lia.name, w.sales.name])
          expect(n.title).not.toContain(name);
      }
      const other = await leo.get(`/api/v1/units`);
      const units = (await other.json()) as { units?: Array<{ name: string }> };
      expect((units.units ?? []).map((u) => u.name)).not.toContain(w.sales.name);
    } finally {
      await ctx?.close();
      await leo.dispose();
      await w.admin.dispose();
    }
  });

  test("Approvals lists skill publish and skill save", async ({ browser }, info) => {
    test.setTimeout(300_000);
    const w = await setupWorld(info.project.name);
    await allowAnaToPublish(w);
    const ana = await apiAs(w.people.ana);
    const lia = await apiAs(w.people.lia);

    // Ana's second skill, pending review in Sales.
    const notesTitle = `Meeting notes ${RUN}`;
    const notes = await seedPersonalSkill(ana, {
      name: `meeting-notes-${RUN}`,
      title: notesTitle,
      description: "How we write meeting notes.",
      body: "# Meeting notes\n\nDecisions first, then owners and dates.\n",
    });
    await okJson(
      "publish Meeting notes",
      await ana.post(`/api/v1/skills/${notes.skillId}/publish`, {
        data: { target: { kind: "unit", unitId: w.sales.id }, seq: notes.seq },
      }),
    );

    // Lia's personal agent drafts a skill through the fake cell: a skill save waiting for her.
    // The shared helper returns the agent with its interview ended (D-16).
    const agent = await freshPersonalAgent(w.people.lia, w.ids.lia);
    let cell: FakeCellPlugin | undefined;
    let ctx: BrowserContext | undefined;
    try {
      cell = await startCell({
        skillDraftFor: (m) => (m.message.text.includes("make a skill") ? { ...FAKE_SKILL_DRAFT } : null),
      });
      await waitBotReady(lia, agent.id);
      const before = (await messagesOf(lia, agent.dmId)).filter((m) => m.authorKind === "agent").length;
      await postAs(lia, agent.dmId, "make a skill from this");
      const plugin = cell;
      await expect
        .poll(() => plugin.skillDraftRequests.length, { ...WAIT, message: "the agent drafted" })
        .toBeGreaterThan(0);
      await expect
        .poll(
          async () => (await messagesOf(lia, agent.dmId)).filter((m) => m.authorKind === "agent").length,
          {
            ...WAIT,
            message: "the agent replied",
          },
        )
        .toBeGreaterThan(before);

      const inbox = await okJson<{
        items: Array<{ type: string; approval?: { id: string; kind: string } }>;
      }>("inbox", await lia.get("/api/v1/approvals-inbox"));
      const publishItem = inbox.items.find((i) => i.approval?.kind === "skill.publish");
      const saveItem = inbox.items.find((i) => i.approval?.kind === "skill.save");
      expect(publishItem, "a skill publish waits for Lia").toBeTruthy();
      expect(saveItem, "a skill save waits for Lia").toBeTruthy();

      const session = await openAs(browser, w.people.lia, info.project.name);
      ctx = session.context;
      const page = session.page;
      await page.goto(`${BASE_URL}/agent/approvals`);
      const pub = inboxItem(page, publishItem?.approval?.id as string);
      const save = inboxItem(page, saveItem?.approval?.id as string);
      await expect(pub).toBeVisible(WAIT);
      await expect(page.locator('[data-testid="approval-item"][data-kind="skill.publish"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="approval-item"][data-kind="skill.save"]')).toHaveCount(1);
      await expect(pub).toContainText(`Publish «${notesTitle}» 1.0.0 to ${w.sales.name}`);
      await expect(pub.getByTestId("approval-item-review")).toBeVisible();
      await expect(save).toContainText(FAKE_SKILL_DRAFT.title);
      await expect(save.getByTestId("approval-item-open")).toBeVisible();
      await reviewScreen(page, "0727-approvals-skill-kinds", { root: '[data-testid="agent-page"]' });

      // Review opens the sheet in place over the page; closing it leaves the page as it was.
      await pub.getByTestId("approval-item-review").click();
      const sheet = page.getByTestId("skill-review-sheet");
      await expect(sheet).toBeVisible(WAIT);
      await expect(sheet).toContainText(notesTitle);
      expect(new URL(page.url()).pathname).toBe("/agent/approvals");
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden(WAIT);
      expect(new URL(page.url()).searchParams.get("review")).toBeNull();
      await expect(pub).toBeVisible();
    } finally {
      await ctx?.close();
      await cell?.stop();
      for (const api of [ana, lia, w.admin]) await api.dispose();
    }
  });
});
