import { randomBytes, randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  expect,
  type Page,
  request,
  test,
} from "@playwright/test";
import { ApiError, Ok } from "../../packages/contracts/src/common.ts";
import { OrgUnit, OrgUnitList, UnitMemberList } from "../../packages/contracts/src/organization.ts";
import {
  ApplySkillImportRequest,
  CreateSkillRuleRequest,
  PromoteSkillRequest,
  PutWorkingFileRequest,
  ReviewDecisionRequest,
  SaveVersionRequest,
  ShareSkillRequest,
  SkillImportRequest,
  SkillImportView,
  SkillReviewStarted,
  SkillRuleView,
  SkillUsageView,
} from "../../packages/contracts/src/skill-store.ts";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { reviewScreen, screenChecks, tagOf } from "../support/agent-section";
import { seedPlan } from "../support/ai-chat";
import { expectTouchTargets } from "../support/layout";
import { publishSkill, seedPersonalSkill } from "../support/skills";
import { type ExportFile, skillArchive, skillMdText } from "../support/zip-fixtures";
import { ADMIN } from "./env";

/**
 * The skill page end to end (07.27-37; SKL-08, SKL-03; D-04, D-09, D-12, D-16, D-17, D-20, D-38, D-60, D-62; UI-SPEC
 * § 2, § 4.5, § 5.4, § Screenshots). Against the real API, web and Garage of the isolated stack, every state is reached
 * by clicking through the page from data seeded through the public `/api/v1` routes as the person who would act: Ana's
 * personal skill shared with Mia (and installed by her from the offer), Ana's skill published to Sales with Lia's
 * review and required by Lia, Mia's own skill with the same name (hidden), and Ana's skill imported from a ZIP (flagged
 * outside content). Fin, outside Sales and never offered anything, finds every one of them unavailable.
 *
 * Every screen goes through `reviewScreen` (axe, names, sideways scroll, 44 px targets below 1024, light and dark) and
 * is saved as `0727-skill-<name>-<390|1440>[-dark].png`: 13 names, 52 files. A screen whose overlay (dialog, sheet,
 * menu) makes the page inert is reviewed twice: the page under it first (`pageChecks`), then the overlay as its root.
 *
 * The world is keyed by the project's tag and a run id (people, units and skills), so a retry or a `--keep-db` run never
 * meets an earlier one. Fictional names, emails on `ocw.test`. Spec-local helpers only (`e2e/support/*` is frozen).
 */

const WAIT = { timeout: 20_000 };
const PAGE = '[data-testid="skill-page"]';
const ON_PAGE = { root: PAGE, touch: PAGE } as const;
const UNAVAILABLE = '[data-testid="skill-unavailable"]';
/**
 * A screen whose prose holds an inline link (SKILL.md's "tone guide", the Hidden-by strip's winner): WCAG 2.5.8 exempts
 * a link inside a sentence from the 24 / 44 px target size, so the page-wide touch check is off and
 * `touchOutsideProse` checks every control outside the prose instead.
 */
const WITH_PROSE = { root: PAGE, touch: false } as const;

const skillUrl = (id: string, query = "") => `${BASE_URL}/skills/${id}${query}`;
const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

// ---------------------------------------------------------------- API helpers (public routes only)

/** The error code of a refused request (`ApiError`), or `unknown` when the body is not one. */
async function errorCode(res: APIResponse): Promise<string> {
  try {
    const body = ApiError.safeParse(await res.json());
    return body.success ? body.data.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

async function ensureOk(res: APIResponse, what: string): Promise<void> {
  if (res.ok()) return;
  throw new Error(`${what}: ${res.status()} ${await res.text()}`);
}

async function okJson<T>(res: APIResponse, what: string): Promise<T> {
  await ensureOk(res, what);
  return (await res.json()) as T;
}

interface Schema<T> {
  parse(data: unknown): T;
}

async function parsed<T>(what: string, res: APIResponse, schema: Schema<T>): Promise<T> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await errorCode(res)}`);
  return schema.parse(await res.json());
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

/** Copied from e2e/support/teams.ts (frozen): the unit `name` under `parentId`, created when missing. */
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

/** Copied from e2e/support/teams.ts (frozen): `unitId` holds exactly `want` (by user id and unit role). */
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
 * A ZIP import that lands flagged (D-60): `POST /skill-imports` (a presigned upload), the PUT straight to object
 * storage, `/uploaded`, `GET /skill-imports/:id` polled until the bounded child has read it (`ready`), then `POST
 * /apply { names, previewHash }` with the hash the preview answered. Returns the new personal skills.
 */
async function importFlagged(
  api: APIRequestContext,
  zip: ExportFile,
  names: readonly string[],
): Promise<Array<{ skillId: string; name: string; title: string }>> {
  const started = await okJson<{ importId: string; upload?: { url: string } }>(
    await api.post("/api/v1/skill-imports", {
      data: SkillImportRequest.parse({ source: "zip", filename: zip.name, bytes: zip.buffer.length }),
    }),
    `start the import of ${zip.name}`,
  );
  if (!started.upload) throw new Error(`import ${zip.name}: no presigned upload`);
  const plain = await request.newContext();
  try {
    const stored = await plain.put(started.upload.url, {
      headers: { "content-type": "application/octet-stream" },
      data: zip.buffer,
    });
    await ensureOk(stored, `store ${zip.name}`);
  } finally {
    await plain.dispose();
  }
  await ensureOk(
    await api.post(`/api/v1/skill-imports/${started.importId}/uploaded`),
    `mark ${zip.name} uploaded`,
  );
  let view: SkillImportView | null = null;
  await expect
    .poll(
      async () => {
        view = SkillImportView.parse(
          await okJson(await api.get(`/api/v1/skill-imports/${started.importId}`), "read the import"),
        );
        if (view.status === "failed") throw new Error(`import ${zip.name} failed: ${view.refusal}`);
        return view.status;
      },
      { timeout: 60_000, message: `${zip.name} read into a preview` },
    )
    .toBe("ready");
  const ready = view as unknown as SkillImportView;
  if (!ready.previewHash) throw new Error(`import ${zip.name}: no preview hash`);
  const applied = await okJson<{
    outcome: string;
    skills?: Array<{ skillId: string; name: string; title: string }>;
  }>(
    await api.post(`/api/v1/skill-imports/${started.importId}/apply`, {
      data: ApplySkillImportRequest.parse({ names, previewHash: ready.previewHash }),
    }),
    `apply the import of ${zip.name}`,
  );
  if (applied.outcome !== "created" || !applied.skills) {
    throw new Error(`import ${zip.name}: ${applied.outcome}`);
  }
  return applied.skills;
}

/**
 * Requires a skill for a unit, following stable (D-19): `POST /skills/:id/rules` as the lead. Spec-local because plan
 * 20's `requireSkill` reads a `ruleId` the route never answers (the route answers the `SkillRuleView`, `id`), and
 * `e2e/support/*` is frozen.
 */
async function requireForUnit(
  lead: APIRequestContext,
  skillId: string,
  unitId: string,
): Promise<SkillRuleView> {
  return parsed(
    `POST /api/v1/skills/${skillId}/rules`,
    await lead.post(`/api/v1/skills/${skillId}/rules`, {
      data: CreateSkillRuleRequest.parse({ target: { kind: "unit", unitId }, version: "stable" }),
    }),
    SkillRuleView,
  );
}

const versionRow = (page: Page, seq: number) =>
  page.locator(`[data-testid="skill-version"][data-seq="${seq}"]`);

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * One saved version through the working copy: each change reads the file's working text (null when new), writes the
 * new text bound to the sha it read, then `POST /working/save`. Returns the saved `{ seq, version }`.
 */
async function saveVersion(
  api: APIRequestContext,
  skillId: string,
  changes: ReadonlyArray<{ path: string; text: (current: string | null) => string }>,
  bump: "patch" | "minor" | "major",
  changelog: string,
): Promise<{ seq: number; version: string }> {
  for (const change of changes) {
    const path = encodePath(change.path);
    const read = await api.get(`/api/v1/skills/${skillId}/versions/working/files/${path}`);
    const current =
      read.status() === 404
        ? null
        : await okJson<{ text?: string; sha256: string }>(read, `read the working ${change.path}`);
    const text = change.text(current?.text ?? null);
    if (current && text === current.text) throw new Error(`${change.path}: the change changes nothing`);
    await ensureOk(
      await api.put(`/api/v1/skills/${skillId}/working/files/${path}`, {
        data: PutWorkingFileRequest.parse({ text, baseSha: current?.sha256 ?? null }),
      }),
      `write the working ${change.path}`,
    );
  }
  return okJson<{ seq: number; version: string }>(
    await api.post(`/api/v1/skills/${skillId}/working/save`, {
      data: SaveVersionRequest.parse({ bump, changelog }),
    }),
    `save a version of ${skillId}`,
  );
}

/** A reviewer's decision on a review, bound to the manifest the reviewer reads (polled until the review is readable). */
async function decide(
  reviewer: APIRequestContext,
  reviewId: string,
  decision: { outcome: "approve" | "reject"; readScripts?: boolean; reason?: string },
): Promise<void> {
  const url = `/api/v1/skill-reviews/${reviewId}`;
  let manifestSha: string | null = null;
  await expect
    .poll(
      async () => {
        const res = await reviewer.get(url);
        manifestSha = res.ok()
          ? (((await res.json()) as { manifestSha?: string }).manifestSha ?? null)
          : null;
        return manifestSha;
      },
      { timeout: 30_000, message: `review ${reviewId} readable by the reviewer` },
    )
    .toEqual(expect.any(String));
  await ensureOk(
    await reviewer.post(`${url}/decision`, {
      data: ReviewDecisionRequest.parse({ ...decision, manifestSha }),
    }),
    `${decision.outcome} review ${reviewId}`,
  );
}

/** `POST /skills/:id/promote` by the author; the reviewer approves it unless `decided` is false (it stays In review). */
async function promote(
  author: APIRequestContext,
  reviewer: APIRequestContext,
  skillId: string,
  seq: number,
  decided = true,
): Promise<{ reviewId: string }> {
  const started = SkillReviewStarted.parse(
    await okJson(
      await author.post(`/api/v1/skills/${skillId}/promote`, { data: PromoteSkillRequest.parse({ seq }) }),
      `promote ${skillId} seq ${seq}`,
    ),
  );
  if (decided) await decide(reviewer, started.reviewId, { outcome: "approve", readScripts: true });
  return { reviewId: started.reviewId };
}

// ---------------------------------------------------------------- the world

interface Person extends Actor {
  id: string;
}

interface SeededSkill {
  id: string;
  name: string;
  title: string;
}

interface World {
  tag: string;
  run: string;
  ana: Person;
  mia: Person;
  lia: Person;
  fin: Person;
  sales: { id: string; name: string };
  /** Ana's personal skill (SKILL.md, references/tone.md, scripts/check.py; 1.0.0 and 1.1.0), shared with Mia. */
  supplier: SeededSkill;
  /** Ana's skill published to Sales through Lia's review (1.0.0) and required for Sales by Lia. */
  brand: SeededSkill;
  /** Mia's personal skill with Brand voice's name: the required one wins (D-20). */
  miaBrand: SeededSkill;
  /** Ana's skill imported from a ZIP: flagged outside content (D-60). */
  imported: SeededSkill;
}

const person = (tag: string, run: string, first: string, last: string): Actor => {
  const slug = first.toLowerCase();
  return {
    name: `${first} ${last}`,
    email: `${slug}.skillpage.${tag}.${run}@ocw.test`,
    password: `${slug}-skill-page-e2e-password-123`,
  };
};

const SUPPLIER_BODY = [
  "# Supplier emails",
  "",
  "How we write to suppliers. Read the [tone guide](references/tone.md) before the first email.",
  "",
  "- Open with the order number.",
  "- Ask one question per email.",
  "",
].join("\n");
const TONE_TEXT = "# Tone\n\nFriendly, short and specific. Thank them for the last delivery.\n";
const CHECK_PY = "def check(subject):\n    return len(subject) <= 80\n";

/** The world of one project (tag) and run: four people, two units, four skills. */
async function seedWorld(project: string): Promise<World> {
  const tag = tagOf(project);
  const run = randomBytes(3).toString("hex");
  const admin = await apiAs(ADMIN);
  try {
    const actors = {
      ana: person(tag, run, "Ana", "Ortiz"),
      mia: person(tag, run, "Mia", "Lund"),
      lia: person(tag, run, "Lia", "Moreno"),
      fin: person(tag, run, "Fin", "Okafor"),
    };
    const ana: Person = { ...actors.ana, id: await ensureMember(admin, actors.ana, "standard") };
    const mia: Person = { ...actors.mia, id: await ensureMember(admin, actors.mia, "standard") };
    const lia: Person = { ...actors.lia, id: await ensureMember(admin, actors.lia, "lead") };
    const fin: Person = { ...actors.fin, id: await ensureMember(admin, actors.fin, "standard") };

    const salesName = `Sales ${tag} ${run}`;
    const units = await listUnits(admin);
    const salesId = await ensureUnit(admin, units, "department", salesName, null);
    const financeId = await ensureUnit(admin, units, "department", `Finance ${tag} ${run}`, null);
    await setMembers(admin, salesId, [
      { userId: ana.id, role: "member" },
      { userId: mia.id, role: "member" },
      { userId: lia.id, role: "lead" },
    ]);
    await setMembers(admin, financeId, [{ userId: fin.id, role: "member" }]);

    const anaApi = await apiAs(ana);
    const miaApi = await apiAs(mia);
    const liaApi = await apiAs(lia);
    try {
      // Supplier emails: v1 from the form, then 1.1.0 with the reference and the script (plan 20's form path).
      const supplierName = `supplier-emails-${run}`;
      const supplierTitle = `Supplier emails ${run}`;
      const supplier = await seedPersonalSkill(anaApi, {
        name: supplierName,
        title: supplierTitle,
        description: "How we write to suppliers: tone, structure and the follow-up rule.",
        body: SUPPLIER_BODY,
        files: [
          { path: "references/tone.md", text: TONE_TEXT },
          { path: "scripts/check.py", text: CHECK_PY },
        ],
      });
      // Shared with Mia (D-18), who installs it from her offer.
      await ensureOk(
        await anaApi.post(`/api/v1/skills/${supplier.skillId}/grants`, {
          data: ShareSkillRequest.parse({ grants: [{ kind: "user", id: mia.id, level: "use" }] }),
        }),
        "share Supplier emails with Mia",
      );
      await ensureOk(
        await miaApi.post(`/api/v1/skill-offers/${supplier.skillId}/install`),
        "Mia installs Supplier emails from her offer",
      );

      // Brand voice: published to Sales through Lia's review, then required for Sales by Lia (D-19, D-26).
      const brandName = `brand-voice-${run}`;
      const brandTitle = `Brand voice ${run}`;
      const brand = await seedPersonalSkill(anaApi, {
        name: brandName,
        title: brandTitle,
        description: "How our company sounds in every email, post and reply.",
        body: BRAND_V1,
      });
      await publishSkill(anaApi, liaApi, brand.skillId, { kind: "unit", unitId: salesId }, brand.seq);
      await requireForUnit(liaApi, brand.skillId, salesId);

      // Mia's own skill with the same name: hidden by the required one (D-20).
      const miaTitle = `My brand voice ${run}`;
      const miaBrand = await seedPersonalSkill(miaApi, {
        name: brandName,
        title: miaTitle,
        description: "My own notes on how I like to sound.",
        body: "# My brand voice\n\nWarm and direct.\n",
      });

      // Ana's import: one skill at the archive's root, always flagged outside content (D-60).
      const importedName = `imported-notes-${run}`;
      const zip = skillArchive(
        [
          {
            name: importedName,
            files: [
              {
                path: "SKILL.md",
                data: skillMdText(
                  {
                    name: importedName,
                    description: "Meeting notes in our format. Use it when someone asks for notes.",
                  },
                  "# Meeting notes\n\nStart with the decisions, then the owners and the dates.\n",
                ),
              },
            ],
          },
        ],
        "root",
      );
      const [imported] = await importFlagged(anaApi, zip, [importedName]);
      if (!imported) throw new Error("the import created no skill");

      return {
        tag,
        run,
        ana,
        mia,
        lia,
        fin,
        sales: { id: salesId, name: salesName },
        supplier: { id: supplier.skillId, name: supplierName, title: supplierTitle },
        brand: { id: brand.skillId, name: brandName, title: brandTitle },
        miaBrand: { id: miaBrand.skillId, name: brandName, title: miaTitle },
        imported: { id: imported.skillId, name: imported.name, title: imported.title },
      };
    } finally {
      await Promise.all([anaApi.dispose(), miaApi.dispose(), liaApi.dispose()]);
    }
  } finally {
    await admin.dispose();
  }
}

const BRAND_V1 = "# Brand voice\n\nWrite like we talk: short sentences and plain words.\n";

/** One world per project, seeded by whichever test runs first (tests run one at a time, in order). */
const worlds = new Map<string, Promise<World>>();
function worldFor(project: string): Promise<World> {
  let world = worlds.get(project);
  if (!world) {
    world = seedWorld(project);
    worlds.set(project, world);
    world.catch(() => worlds.delete(project));
  }
  return world;
}

const LEGAL_NOTE = "<!-- Legal still checks the claims section. -->";

/** Replaces `from` with `to` in a file's text, refusing a text that does not hold `from` (the seed would drift). */
function swap(text: string | null, from: string, to: string): string {
  if (text === null || !text.includes(from)) throw new Error(`the file does not hold "${from}"`);
  return text.replace(from, to);
}

interface Versions {
  /** Ana's request to promote 1.2.0, left pending for Lia (In review). */
  pendingReviewId: string;
}

/**
 * Brand voice's history and Supplier emails' one use, as the people who would make them (D-04, D-26, D-31):
 * - 1.1.0: Ana saves a version (a candidate, the skill is Sales'), Lia approves its promotion: Stable.
 * - 1.2.0: Ana adds an HTML comment (one `html_comment` warning) and asks to promote it; nobody decides: In review.
 * - 1.3.0: Ana rewords the tone line, drops the comment and adds `references/examples.md`: the Candidate.
 * - Ana types `/supplier-emails-<run> …` in an AI chat with Skills on: one `ai_chat` use (her ChatGPT plan, the e2e
 *   sign-in seed every AI chat spec uses).
 * The skill holds one candidate pointer and Promote waits while a request is in review, so 1.2.0 shows In review and
 * 1.3.0 Candidate until Lia rejects the request in the test.
 */
async function seedVersions(w: World): Promise<Versions> {
  const ana = await apiAs(w.ana);
  const lia = await apiAs(w.lia);
  try {
    const v2 = await saveVersion(
      ana,
      w.brand.id,
      [
        {
          path: "SKILL.md",
          text: (t) => swap(t, "plain words.", "plain words.\n\nSay what you mean in the first line."),
        },
      ],
      "minor",
      "Adds the first-line rule.",
    );
    expect(v2.version).toBe("1.1.0");
    await promote(ana, lia, w.brand.id, v2.seq);
    const v3 = await saveVersion(
      ana,
      w.brand.id,
      [
        {
          path: "SKILL.md",
          text: (t) =>
            swap(
              t,
              "Say what you mean in the first line.",
              `Say what you mean in the first line.\n\n${LEGAL_NOTE}`,
            ),
        },
      ],
      "minor",
      "Adds a note for the claims check.",
    );
    expect(v3.version).toBe("1.2.0");
    const pending = await promote(ana, lia, w.brand.id, v3.seq, false);
    const v4 = await saveVersion(
      ana,
      w.brand.id,
      [
        {
          path: "SKILL.md",
          text: (t) =>
            swap(t, "short sentences and plain words.", "short sentences, plain words, no jargon.").replace(
              `\n\n${LEGAL_NOTE}`,
              "",
            ),
        },
        {
          path: "references/examples.md",
          text: () => '# Examples\n\n- "Thanks for the quick delivery."\n- "Here is what changes for you."\n',
        },
      ],
      "minor",
      "Rewords the tone line and adds examples.",
    );
    expect(v4.version).toBe("1.3.0");

    await seedPlan(ana);
    await ensureOk(
      await ana.post("/api/v1/ai-chats", {
        data: {
          clientMessageId: `e2e-${randomUUID()}`,
          body: `/${w.supplier.name} Draft a reminder for order 1042.`,
          model: PLAN_MODEL,
          tools: { web: false, skills: true },
        },
      }),
      "Ana's AI chat with Supplier emails",
    );
    await expect
      .poll(
        async () =>
          SkillUsageView.parse(
            await okJson(await ana.get(`/api/v1/skills/${w.supplier.id}/usage`), "read the usage"),
          ).uses.ai_chat,
        { timeout: 60_000, message: "Supplier emails counts Ana's AI chat use" },
      )
      .toBeGreaterThanOrEqual(1);
    return { pendingReviewId: pending.reviewId };
  } finally {
    await Promise.all([ana.dispose(), lia.dispose()]);
  }
}

const PLAN_MODEL = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" } as const;

const seededVersions = new Map<string, Promise<Versions>>();
function versionsFor(project: string, w: World): Promise<Versions> {
  let seeded = seededVersions.get(project);
  if (!seeded) {
    seeded = seedVersions(w);
    seededVersions.set(project, seeded);
    seeded.catch(() => seededVersions.delete(project));
  }
  return seeded;
}

// ---------------------------------------------------------------- page helpers

/** Opens `/skills/<id>[query]` and waits for the page frame. */
async function openSkill(page: Page, id: string, query = ""): Promise<void> {
  await page.goto(skillUrl(id, query));
  await expect(page.getByTestId("skill-page")).toBeVisible(WAIT);
}

/** The screen checks of `reviewScreen` without a capture, in light and dark (the page under an overlay). */
async function pageChecks(
  page: Page,
  label: string,
  opts: { root?: string; touch?: string | false } = ON_PAGE,
): Promise<void> {
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await screenChecks(page, `${label} (${theme})`, opts);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

/** The touch check of a `WITH_PROSE` screen: the header band, the tab list and the facts aside (every control there). */
async function touchOutsideProse(page: Page): Promise<void> {
  await expectTouchTargets(page, page.locator(`${PAGE} > :first-child`));
  await expectTouchTargets(page, page.getByTestId("skill-page").getByRole("tablist"));
  const aside = page.getByTestId("skill-page").locator("aside");
  if ((await aside.count()) > 0) await expectTouchTargets(page, aside.first());
  for (const strip of ["skill-offer-banner", "skill-outside-strip", "skill-archived-strip"]) {
    const found = page.getByTestId(strip);
    if ((await found.count()) > 0) await expectTouchTargets(page, found.first());
  }
}

/** Picks `option` in one of the compare bar's selects. */
async function pick(page: Page, testId: string, option: string): Promise<void> {
  const trigger = page.getByTestId(testId);
  // After a long run in one browser the popup's option kept flipping between "not stable" and "not visible", and a
  // plain click waited out the 8 min test timeout (pipeline 467, desktop and mobile). Open, pick and check as one
  // retried step instead; the trigger's text still proves the pick.
  await expect(async () => {
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click({ timeout: 5_000 });
    await page.getByRole("option", { name: option, exact: true }).click({ force: true, timeout: 5_000 });
    await expect(trigger).toContainText(option, { timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
}

/** Opens the open file's ⋯ menu (Files) and answers its surface. */
async function fileMenu(page: Page) {
  await page.getByTestId("file-viewer").getByTestId("file-viewer-menu").click();
  const menu = page.getByTestId("skill-file-menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Opens a version row's ⋯ menu and answers its surface. */
async function versionMenu(page: Page, seq: number) {
  await versionRow(page, seq).getByTestId("skill-version-menu").click();
  const menu = page.getByTestId("skill-version-menu-surface");
  await expect(menu).toBeVisible();
  return menu;
}

/** Closes an open menu or sheet with Escape and waits for `surface` to leave. */
async function closeSurface(page: Page, surface: ReturnType<Page["getByTestId"]>): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(surface).toHaveCount(0);
}

/** A signed-in browser for `who`, sized like the project; every one is closed at the end of its test. */
async function signIn(
  browser: Parameters<typeof openAs>[0],
  who: Actor,
  project: string,
  opened: BrowserContext[],
): Promise<Page> {
  const { context, page } = await openAs(browser, who, project);
  opened.push(context);
  return page;
}

// ---------------------------------------------------------------- the journeys

test.describe("skill page (07.27-37)", () => {
  test("overview, outside content, installed menu, required, hidden by and unavailable", async ({
    browser,
  }, info) => {
    test.setTimeout(420_000);
    const project = info.project.name;
    const mobile = project === "mobile";
    const w = await worldFor(project);
    const opened: BrowserContext[] = [];
    try {
      // ---- overview: Ana on her own skill (D-16, U-27).
      const ana = await signIn(browser, w.ana, project, opened);
      await openSkill(ana, w.supplier.id);
      await expect(ana.getByTestId("skill-page")).toHaveAttribute("data-maintainer", "true");
      const overview = ana.getByTestId("skill-overview-body");
      await expect(overview.getByRole("heading", { name: "Supplier emails" })).toBeVisible();
      await expect(overview).toContainText("Ask one question per email.");
      if (mobile) {
        const about = ana.getByRole("button", { name: "About this skill" });
        await expect(about).toHaveAttribute("aria-expanded", "false");
        await about.click();
        await expect(about).toHaveAttribute("aria-expanded", "true");
      }
      const facts = ana.getByTestId("skill-facts");
      await expect(facts).toBeVisible();
      await expect(facts).toContainText(w.supplier.name);
      await expect(facts).toContainText("1.1.0 · Stable");
      await touchOutsideProse(ana);
      await reviewScreen(ana, "0727-skill-overview", WITH_PROSE);

      // The relative link opens the Files tab on that file, in the same tab.
      await overview.getByRole("link", { name: "tone guide" }).click();
      await expect(ana).toHaveURL(/[?&]tab=files(&|$)/, WAIT);
      await expect(ana).toHaveURL(/[?&]path=references%2Ftone\.md(&|$)/);
      expect(new URL(ana.url()).pathname).toBe(`/skills/${w.supplier.id}`);
      expect(ana.context().pages(), "the link stays in the same tab").toHaveLength(1);
      const viewer = ana.getByTestId("file-viewer");
      await expect(viewer.getByTestId("file-viewer-name")).toHaveText("tone.md", WAIT);
      await expect(viewer).toContainText("Thank them for the last delivery.");

      // ---- outside: Ana's imported skill, flagged until she marks it reviewed (D-12, D-60).
      await openSkill(ana, w.imported.id);
      const strip = ana.getByTestId("skill-outside-strip");
      await expect(strip).toContainText("This version came from outside content.");
      await pageChecks(ana, "0727-skill-outside page");
      await strip.getByTestId("skill-mark-reviewed").click();
      const markDialog = ana.getByTestId("skill-review-mark-dialog");
      await expect(markDialog).toBeVisible();
      await expect(markDialog).toContainText(`Mark 1.0.0 of “${w.imported.title}” as reviewed?`);
      await expect(markDialog).toContainText("Read every file first");
      await reviewScreen(ana, "0727-skill-outside", {
        root: '[data-testid="skill-review-mark-dialog"]',
        touch: '[data-testid="skill-review-mark-dialog"]',
      });
      await markDialog.getByTestId("skill-review-mark-confirm").click();
      await expect(toastWith(ana, "Marked as reviewed.")).toBeVisible(WAIT);
      await expect(markDialog).toHaveCount(0);
      await ana.reload();
      await expect(ana.getByTestId("skill-page")).toBeVisible(WAIT);
      await expect(ana.getByTestId("skill-outside-strip")).toHaveCount(0);

      // ---- installed menu: Mia on the skill Ana shared with her (D-17). Not a maintainer: no maintainer acts.
      const mia = await signIn(browser, w.mia, project, opened);
      await openSkill(mia, w.supplier.id);
      await expect(mia.getByTestId("skill-page")).toHaveAttribute("data-maintainer", "false");
      await expect(mia.getByTestId("skill-share")).toHaveCount(0);
      await expect(mia.getByTestId("skill-tab-access")).toHaveCount(0);
      await expect(mia.getByTestId("skill-tab-overview")).toBeVisible();
      await mia.getByTestId("skill-more").click();
      const more = mia.getByTestId("skill-more-surface");
      await expect(more.getByTestId("skill-more-copy-link")).toBeVisible();
      for (const id of [
        "skill-more-share",
        "skill-more-archive",
        "skill-more-restore",
        "skill-more-delete",
        "skill-more-mark-reviewed",
      ]) {
        await expect(more.getByTestId(id), `Mia's More has no ${id}`).toHaveCount(0);
      }
      await mia.keyboard.press("Escape");
      await expect(more).toHaveCount(0);
      await touchOutsideProse(mia);
      await pageChecks(mia, "0727-skill-installed-menu page", WITH_PROSE);

      await mia.getByTestId("skill-installed").click();
      const installed = mia.getByTestId("skill-installed-surface");
      const menu = installed.getByTestId("skill-installed-menu");
      await expect(menu).toBeVisible();
      if (mobile) await expect(installed).toHaveAttribute("data-surface", "sheet");
      await expect(menu.getByTestId("skill-channel-stable")).toContainText("Stable · 1.1.0");
      await expect(menu.getByTestId("skill-channel-stable")).toContainText("Gets each new stable version.");
      // A personal skill has no candidates (D-04): no "Try new versions".
      await expect(menu.getByTestId("skill-channel-candidate")).toHaveCount(0);
      await expect(menu.getByTestId("skill-channel-pin")).toContainText("Pin this version · 1.1.0");
      await expect(menu.getByTestId("skill-uninstall")).toContainText("Uninstall");
      await reviewScreen(mia, "0727-skill-installed-menu", {
        root: '[data-testid="skill-installed-surface"]',
        touch: '[data-testid="skill-installed-surface"]',
      });
      await mia.keyboard.press("Escape");
      await expect(installed).toHaveCount(0);

      // ---- required: Mia on Brand voice, which Lia requires for Sales (D-19, S4).
      await openSkill(mia, w.brand.id);
      const required = mia.getByTestId("skill-required");
      await expect(required).toBeVisible();
      await expect(mia.getByTestId("skill-installed")).toHaveCount(0);
      await expect(mia.getByTestId("skill-install")).toHaveCount(0);
      if (mobile) {
        await expect(mia.getByRole("region", { name: "Required" })).toHaveText(
          `Required by ${w.sales.name} for you. It can't be removed.`,
        );
      }
      await required.click();
      const popover = mia.getByTestId("skill-required-popover");
      await expect(popover).toContainText(
        `Required by ${w.sales.name}. It's on for you everywhere and can't be removed.`,
      );
      await expect(popover).toContainText("Version: follows stable");
      await expect(popover).toContainText(`Ask a lead of ${w.sales.name} to change it.`);
      await expect(popover.getByRole("button")).toHaveCount(0);
      // The popover is not modal: the page under it and the popover are both checked, then captured together.
      await pageChecks(mia, "0727-skill-required popover", {
        root: '[data-testid="skill-required-popover"]',
        touch: '[data-testid="skill-required-popover"]',
      });
      await reviewScreen(mia, "0727-skill-required", ON_PAGE);
      await mia.keyboard.press("Escape");

      // ---- hidden: Mia's own skill with the same name loses to the required one (D-20).
      await openSkill(mia, w.miaBrand.id);
      const hidden = mia.getByTestId("skill-hidden-strip");
      await expect(hidden).toHaveText(
        `Your agents don't use this skill: «${w.brand.title}» has the same name and wins (it's required by ${w.sales.name}).`,
      );
      await expect(hidden.getByRole("link", { name: w.brand.title })).toHaveAttribute(
        "href",
        `/skills/${w.brand.id}`,
      );
      await touchOutsideProse(mia);
      await reviewScreen(mia, "0727-skill-hidden", WITH_PROSE);

      // ---- unavailable: Fin (not offered it) and a random id read the same words, naming nothing (D-62).
      const fin = await signIn(browser, w.fin, project, opened);
      await fin.goto(skillUrl(w.supplier.id));
      const unavailable = fin.getByTestId("skill-unavailable");
      await expect(unavailable).toBeVisible(WAIT);
      await expect(unavailable).toContainText("This skill isn't available");
      await expect(unavailable).toContainText("It may have been deleted, or it isn't shared with you.");
      await expect(fin.getByTestId("skill-page")).toHaveCount(0);
      const foreign = (await unavailable.innerText()).trim();
      const finBody = await fin.locator("body").innerText();
      expect(finBody, "the page names no title").not.toContain(w.supplier.title);
      expect(finBody, "the page names no owner").not.toContain(w.ana.name);
      expect(await fin.title()).not.toContain(w.supplier.title);
      await reviewScreen(fin, "0727-skill-unavailable", { root: UNAVAILABLE, touch: UNAVAILABLE });

      await fin.goto(skillUrl(randomUUID()));
      await expect(fin.getByTestId("skill-unavailable")).toBeVisible(WAIT);
      expect((await fin.getByTestId("skill-unavailable").innerText()).trim()).toBe(foreign);

      // The API answers both the same way (T-0727-37-I).
      const finApi = await apiAs(w.fin);
      try {
        const a = await finApi.get(`/api/v1/skills/${w.supplier.id}`);
        const b = await finApi.get(`/api/v1/skills/${randomUUID()}`);
        expect(a.status()).toBe(404);
        expect(b.status()).toBe(a.status());
        expect(await errorCode(a)).toBe(await errorCode(b));
      } finally {
        await finApi.dispose();
      }
    } finally {
      for (const c of opened) await c.close();
    }
  });

  test("files, versions with roll back, diff, usage, access and archive", async ({ browser }, info) => {
    test.setTimeout(480_000);
    const project = info.project.name;
    const mobile = project === "mobile";
    const w = await worldFor(project);
    const seeded = await versionsFor(project, w);
    expect(seeded.pendingReviewId).toEqual(expect.any(String));
    const opened: BrowserContext[] = [];
    try {
      // ---- files: Ana on Supplier emails (D-16, UI-SPEC § 2.4). SKILL.md first, then the folders.
      const ana = await signIn(browser, w.ana, project, opened);
      await openSkill(ana, w.supplier.id, "?tab=files");
      const tree = ana.getByTestId("skill-file-tree");
      await expect(tree.getByTestId("skill-file-row").first()).toBeVisible(WAIT);
      const order = await tree
        .locator('[data-testid="skill-file-row"], [data-testid="skill-file-folder"]')
        .evaluateAll((els) =>
          els.map(
            (e) =>
              e.getAttribute("data-path") ?? `${(e.getAttribute("data-folder") ?? "").replace(/\/$/, "")}/`,
          ),
        );
      expect(order).toEqual([
        "SKILL.md",
        "references/",
        "references/tone.md",
        "scripts/",
        "scripts/check.py",
      ]);
      const toneRow = tree.locator('[data-testid="skill-file-row"][data-path="references/tone.md"]');
      // 390: the tree is its own screen and is captured before the file opens; 1440: the tree beside the open file.
      const captureFiles = () => reviewScreen(ana, "0727-skill-files", ON_PAGE);
      if (mobile) {
        await captureFiles();
        await toneRow.click();
        await expect(ana.getByTestId("skill-files-back")).toBeVisible();
        await expect(tree).toBeHidden();
      } else {
        await toneRow.click();
      }
      const viewer = ana.getByTestId("file-viewer");
      await expect(viewer.getByTestId("file-viewer-name")).toHaveText("tone.md", WAIT);
      await expect(viewer).toContainText("Thank them for the last delivery.");
      await expect(ana).toHaveURL(/[?&]path=references%2Ftone\.md(&|$)/);
      if (!mobile) await captureFiles();

      let menu = await fileMenu(ana);
      for (const id of [
        "skill-file-download",
        "skill-file-copy-path",
        "skill-file-rename",
        "skill-file-delete",
      ]) {
        await expect(menu.getByTestId(id), `${id} on a maintainer's file`).toBeEnabled();
      }
      await closeSurface(ana, menu);
      if (mobile) {
        await ana.getByTestId("skill-files-back").click();
        await expect(tree).toBeVisible();
      }
      await tree.locator('[data-testid="skill-file-row"][data-path="SKILL.md"]').click();
      await expect(viewer.getByTestId("file-viewer-name")).toHaveText("SKILL.md", WAIT);
      menu = await fileMenu(ana);
      await expect(menu.getByTestId("skill-file-download")).toBeEnabled();
      for (const id of ["skill-file-rename", "skill-file-delete"]) {
        await expect(menu.getByTestId(id), `${id} on SKILL.md`).toBeDisabled();
        await expect(menu.getByTestId(id)).toContainText("Every skill needs a SKILL.md at its root.");
      }
      await closeSurface(ana, menu);

      // A reader (Mia) gets Download and Copy path only, no Edit, and no Roll back on any version (T-0727-37-E).
      const mia = await signIn(browser, w.mia, project, opened);
      await openSkill(mia, w.supplier.id, "?tab=files&path=references%2Ftone.md");
      await expect(mia.getByTestId("file-viewer").getByTestId("file-viewer-name")).toHaveText(
        "tone.md",
        WAIT,
      );
      await expect(mia.getByTestId("file-mode-edit")).toHaveCount(0);
      menu = await fileMenu(mia);
      await expect(menu.getByTestId("skill-file-download")).toBeVisible();
      await expect(menu.getByTestId("skill-file-copy-path")).toBeVisible();
      await expect(menu.getByTestId("skill-file-rename")).toHaveCount(0);
      await expect(menu.getByTestId("skill-file-delete")).toHaveCount(0);
      await closeSurface(mia, menu);
      await openSkill(mia, w.supplier.id, "?tab=versions");
      await expect(versionRow(mia, 1)).toBeVisible(WAIT);
      await expect(mia.getByTestId("skill-version-rollback")).toHaveCount(0);
      menu = await versionMenu(mia, 1);
      await expect(menu.getByTestId("skill-version-download")).toBeVisible();
      await expect(menu.getByTestId("skill-version-menu-rollback")).toHaveCount(0);
      await closeSurface(mia, menu);

      // ---- versions: Lia, lead of Sales, on Brand voice (D-04, D-26, UI-SPEC § 2.6).
      const lia = await signIn(browser, w.lia, project, opened);
      await openSkill(lia, w.brand.id, "?tab=versions");
      const v = (seq: number) => versionRow(lia, seq);
      await expect(v(4)).toBeVisible(WAIT);
      await expect(v(2)).toHaveAttribute("data-label", "stable");
      await expect(v(2)).toContainText("Stable");
      await expect(v(3)).toContainText("In review");
      await expect(v(4)).toHaveAttribute("data-label", "candidate");
      await expect(v(4)).toContainText("Candidate");
      // The row counts the warning; its inline list has no findings source yet (see SUMMARY), so it is closed again
      // and the code-and-line sentence is read where the version's findings are served: 1.2.0's review.
      const warnings = v(3).getByTestId("skill-version-warnings");
      await expect(warnings).toHaveText("1 warning");
      await expect(warnings).toHaveAttribute("aria-expanded", "false");
      // Promote waits while 1.2.0's request is in review; Roll back on the version before stable; Review for Lia.
      if (mobile) {
        menu = await versionMenu(lia, 1);
        await expect(menu.getByTestId("skill-version-menu-rollback")).toHaveText("Roll back to this");
        await closeSurface(lia, menu);
        menu = await versionMenu(lia, 4);
        await expect(menu.getByTestId("skill-version-menu-promote")).toHaveCount(0);
        await closeSurface(lia, menu);
        menu = await versionMenu(lia, 3);
        await expect(menu.getByTestId("skill-version-menu-review")).toBeVisible();
        await closeSurface(lia, menu);
      } else {
        await expect(v(1).getByTestId("skill-version-rollback")).toHaveText("Roll back to this");
        await expect(v(3).getByTestId("skill-version-review")).toBeVisible();
        await expect(v(4).getByTestId("skill-version-promote")).toHaveCount(0);
      }
      await reviewScreen(lia, "0727-skill-versions", ON_PAGE);

      // Roll back with Undo (U-11): 1.0.0 is stable, then Undo puts 1.1.0 back.
      if (mobile) {
        menu = await versionMenu(lia, 1);
        await menu.getByTestId("skill-version-menu-rollback").click();
      } else {
        await v(1).getByTestId("skill-version-rollback").click();
      }
      const rolled = toastWith(
        lia,
        "Rolled back to 1.0.0. It's the stable version again for everyone who follows stable.",
      );
      await expect(rolled).toBeVisible(WAIT);
      await expect(v(1)).toHaveAttribute("data-label", "stable", WAIT);
      await rolled.getByRole("button", { name: "Undo" }).click();
      await expect(v(2)).toHaveAttribute("data-label", "stable", WAIT);
      await lia.reload();
      await expect(v(2)).toHaveAttribute("data-label", "stable", WAIT);
      await expect(v(1)).toHaveAttribute("data-label", "none");

      // Lia opens 1.2.0's review: its finding names the file, the line and the closed sentence, never the comment.
      // She rejects it there, so 1.2.0 reads Not approved and 1.3.0 can be promoted.
      if (mobile) {
        menu = await versionMenu(lia, 3);
        await menu.getByTestId("skill-version-menu-review").click();
      } else {
        await v(3).getByTestId("skill-version-review").click();
      }
      const sheet = lia.getByTestId("skill-review-sheet");
      const reviewFindings = sheet.getByTestId("skill-review-findings");
      await expect(reviewFindings).toContainText(/SKILL\.md, line \d+: an HTML comment hides text\./, WAIT);
      await expect(reviewFindings, "a finding names its code and line, never the value").not.toContainText(
        "Legal",
      );
      await sheet.getByTestId("skill-review-reject").click();
      const rejectDialog = lia.getByTestId("skill-review-reject-dialog");
      await expect(rejectDialog).toContainText("Reject 1.2.0?");
      await rejectDialog
        .getByTestId("skill-review-reject-reason")
        .fill("Hold the claims note until legal is done.");
      await rejectDialog.getByTestId("skill-review-reject-confirm").click();
      await expect(toastWith(lia, `Rejected. ${w.ana.name} was told.`)).toBeVisible(WAIT);
      await expect(rejectDialog).toHaveCount(0);
      if ((await sheet.count()) > 0) await closeSurface(lia, sheet);
      await lia.reload();
      await expect(v(3)).toContainText("Not approved", WAIT);
      if (mobile) {
        menu = await versionMenu(lia, 4);
        await expect(menu.getByTestId("skill-version-menu-promote")).toHaveText("Promote…");
        await closeSurface(lia, menu);
      } else {
        await expect(v(4).getByTestId("skill-version-promote")).toHaveText("Promote…");
      }

      // ---- diff: 1.1.0 against 1.3.0 through the compare bar (CD-13); one unified column at 390.
      await pick(lia, "skill-compare-from", "1.1.0 · Stable");
      await pick(lia, "skill-compare-to", "1.3.0 · Candidate");
      await lia.getByTestId("skill-compare").click();
      await expect(lia).toHaveURL(/[?&]compare=/, WAIT);
      const diff = lia.getByTestId("skill-diff");
      await expect(diff.getByRole("status")).toHaveText("2 files changed · 1 added · 0 removed", WAIT);
      await expect(
        diff.locator('[data-testid="skill-diff-file"][data-path="references/examples.md"]'),
      ).toBeVisible();
      await diff.locator('[data-testid="skill-diff-file"][data-path="SKILL.md"]').click();
      const lines = diff.getByTestId("memory-diff");
      await expect(lines).toHaveAttribute("data-layout", mobile ? "unified" : /^(split|unified)$/, WAIT);
      await expect(lines).toContainText("no jargon");
      await expect(lines.locator(".cm-changedLine").first()).toBeVisible();
      await reviewScreen(lia, "0727-skill-diff", ON_PAGE);

      // ---- usage: counts only, no names (D-35, UI-SPEC § 2.7).
      await openSkill(ana, w.supplier.id, "?tab=usage");
      const usage = ana.getByTestId("skill-usage");
      await expect(usage).not.toHaveAttribute("aria-busy", "true", WAIT);
      for (const label of ["Agents", "Work Zone", "AI chats"]) await expect(usage).toContainText(label);
      await expect(usage.locator("li", { hasText: "AI chats" })).toHaveText(
        /AI chats\s*1\s*uses in the last 30 days/,
      );
      await expect(usage).toContainText("Installed by 2 people");
      await expect(usage).toContainText("Counts only. Tandem doesn't show who used a skill.");
      for (const name of [w.ana.name, w.mia.name]) await expect(usage).not.toContainText(name);
      await reviewScreen(ana, "0727-skill-usage", ON_PAGE);

      // ---- access-personal: Mia's grant, installed, and the Danger zone (D-18, UI-SPEC § 2.7).
      await openSkill(ana, w.supplier.id, "?tab=access");
      const access = ana.getByTestId("skill-access");
      const grant = access.getByTestId("skill-grants").getByTestId("skill-grant");
      await expect(grant).toHaveCount(1, WAIT);
      await expect(grant).toHaveAttribute("data-kind", "user");
      await expect(grant).toHaveAttribute("data-state", "installed");
      await expect(grant).toContainText(w.mia.name);
      await expect(grant).toContainText("Installed");
      await expect(access.getByText("Danger zone")).toBeVisible();
      await expect(access.getByTestId("skill-access-archive")).toBeVisible();
      await expect(access.getByTestId("skill-access-delete")).toHaveAttribute("aria-disabled", "true");
      await expect(access).toContainText("Others have it installed. Archive it instead.");
      await reviewScreen(ana, "0727-skill-access-personal", ON_PAGE);

      // ---- access-team: Lia's rule for Sales, with Edit and Stop (D-19).
      await openSkill(lia, w.brand.id, "?tab=access");
      const rule = lia.getByTestId("skill-rule");
      await expect(rule).toContainText(`Required for ${w.sales.name} · follows stable`, WAIT);
      await expect(rule.getByTestId("skill-rule-edit")).toBeVisible();
      await expect(rule.getByTestId("skill-rule-stop")).toBeVisible();
      await reviewScreen(lia, "0727-skill-access-team", ON_PAGE);

      // ---- archived: archive from More; Delete waits while Mia holds it (D-09, UI-SPEC § 2.8).
      await openSkill(ana, w.supplier.id);
      await ana.getByTestId("skill-more").click();
      await ana.getByTestId("skill-more-surface").getByTestId("skill-more-archive").click();
      const archiveDialog = ana.getByTestId("skill-archive-dialog");
      await expect(archiveDialog).toContainText(`Archive “${w.supplier.title}”?`);
      await archiveDialog.getByTestId("skill-archive-confirm").click();
      await expect(toastWith(ana, `Archived «${w.supplier.title}».`)).toBeVisible(WAIT);
      const archived = ana.getByTestId("skill-archived-strip");
      await expect(archived).toContainText("Archived. It doesn't load anywhere.");
      await expect(archived.getByTestId("skill-archived-restore")).toBeVisible();
      await touchOutsideProse(ana);
      await pageChecks(ana, "0727-skill-archived page", WITH_PROSE);
      await ana.getByTestId("skill-more").click();
      const more = ana.getByTestId("skill-more-surface");
      const del = more.getByTestId("skill-more-delete");
      await expect(del).toBeDisabled();
      await expect(del).toContainText("Others have it installed. Archive it instead.");
      await reviewScreen(ana, "0727-skill-archived", {
        root: '[data-testid="skill-more-surface"]',
        touch: '[data-testid="skill-more-surface"]',
      });
      await closeSurface(ana, more);

      await archived.getByTestId("skill-archived-restore").click();
      await expect(toastWith(ana, `Restored «${w.supplier.title}».`)).toBeVisible(WAIT);
      await expect(ana.getByTestId("skill-archived-strip")).toHaveCount(0);

      // Stop sharing with Mia (her install goes with it), archive again: Delete is open and lands on /skills.
      await ana.getByTestId("skill-tab-access").click();
      await ana.getByRole("button", { name: `Stop sharing with ${w.mia.name}` }).click();
      await expect(toastWith(ana, `Stopped sharing with ${w.mia.name}.`)).toBeVisible(WAIT);
      await expect(ana.getByTestId("skill-access")).toContainText(
        "Not shared. Share it to offer it to people or teams.",
      );
      await ana.getByTestId("skill-access-archive").click();
      await archiveDialog.getByTestId("skill-archive-confirm").click();
      await expect(ana.getByTestId("skill-archived-strip")).toBeVisible(WAIT);
      await ana.getByTestId("skill-more").click();
      await expect(del).toBeEnabled(WAIT);
      await del.click();
      const deleteDialog = ana.getByTestId("skill-delete-dialog");
      await expect(deleteDialog).toBeVisible();
      await deleteDialog.getByTestId("skill-delete-confirm").click();
      await expect(toastWith(ana, `Deleted «${w.supplier.title}».`)).toBeVisible(WAIT);
      await expect(ana).toHaveURL(/\/skills(\?.*)?$/, WAIT);
      await ana.goto(skillUrl(w.supplier.id));
      await expect(ana.getByTestId("skill-unavailable")).toBeVisible(WAIT);
    } finally {
      for (const c of opened) await c.close();
    }
  });
});
