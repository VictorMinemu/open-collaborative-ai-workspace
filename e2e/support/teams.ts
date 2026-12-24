import type { APIRequestContext, APIResponse, Browser, BrowserContext } from "@playwright/test";
import { expect } from "@playwright/test";
import { ApiError, Ok } from "../../packages/contracts/src/common.ts";
import { OrgUnit, OrgUnitList, UnitMemberList } from "../../packages/contracts/src/organization.ts";
import {
  WorkProjectCreation,
  WorkProjectCreationTargets,
} from "../../packages/contracts/src/work-projects.ts";
import { type Actor, BASE_URL, ensureMember } from "./actors";
import { removeTeamProject } from "./work-zone-projects";

/**
 * The Teams journey's world (07.22-27; D-03, D-13, D-14, D-15, D-20, P5) on the isolated stack, through the public API
 * only. Each Playwright project has its own tag ("1440" desktop, "390" mobile), so the two never share a unit or a
 * person. Fictional names and emails only. Relative imports only, so the Playwright specs load this file as is.
 *   - department "Sales <tag>" (top level) holding the team "Marketing <tag>", led by "Lea Park <tag>" (org role
 *     `lead`) with "Sia Gómez <tag>" (standard) as a member, and the team "Support <tag>" with nobody in it;
 *   - "Leo Ruiz <tag>" and "Mia Chen <tag>" (standard), in the organization but not in Marketing.
 * `setupTeams` also undoes an earlier attempt of the same project (a retry, a `--keep-db` run): Marketing keeps only
 * Lea and Sia, Support nobody, and nothing is left inside Marketing (its sub-teams and projects are removed).
 */

export type TeamsTag = "1440" | "390";

export function teamsTag(project: string): TeamsTag {
  return project === "mobile" ? "390" : "1440";
}

/** A person of the journey with their user id. */
export interface Person extends Actor {
  id: string;
}

export interface TeamsWorld {
  tag: TeamsTag;
  departmentId: string;
  marketingId: string;
  supportId: string;
  lea: Person;
  sia: Person;
  leo: Person;
  mia: Person;
  names: {
    department: string;
    marketing: string;
    support: string;
    content: string;
    project: string;
  };
}

/** The error code of a refused request (`ApiError`), or `unknown` when the body is not one. */
async function errorCode(res: APIResponse): Promise<string> {
  try {
    const body = ApiError.safeParse(await res.json());
    return body.success ? body.data.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

interface Schema<T> {
  parse(data: unknown): T;
}

async function parsed<T>(what: string, res: APIResponse, schema: Schema<T>): Promise<T> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await errorCode(res)}`);
  return schema.parse(await res.json());
}

const personOf = (tag: TeamsTag, first: string, last: string, slug: string): Actor => ({
  name: `${first} ${last} ${tag}`,
  email: `${slug}.teams.${tag}@ocw.test`,
  password: `${slug}-teams-e2e-password-123`,
});

export const listUnits = async (api: APIRequestContext) =>
  (await parsed("GET /api/v1/units", await api.get("/api/v1/units"), OrgUnitList)).units;

export const unitMembers = async (api: APIRequestContext, unitId: string) =>
  (
    await parsed(
      `GET /api/v1/units/${unitId}/members`,
      await api.get(`/api/v1/units/${unitId}/members`),
      UnitMemberList,
    )
  ).members;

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

/** Removes every unit inside `parentId` (deepest first; a team project's folders are unlinked first). */
async function clearInside(admin: APIRequestContext, parentId: string): Promise<void> {
  const units = await listUnits(admin);
  const inside = units.filter((u) => u.parentId === parentId);
  for (const u of inside) {
    if (u.kind === "project") {
      await removeTeamProject(admin, { unitId: u.id, parentId, ownParent: false });
      continue;
    }
    await clearInside(admin, u.id);
    await parsed(`DELETE /api/v1/units/${u.id}`, await admin.delete(`/api/v1/units/${u.id}`), Ok);
  }
}

export async function setupTeams(admin: APIRequestContext, tag: TeamsTag): Promise<TeamsWorld> {
  const actors = {
    lea: personOf(tag, "Lea", "Park", "lea"),
    sia: personOf(tag, "Sia", "Gómez", "sia"),
    leo: personOf(tag, "Leo", "Ruiz", "leo"),
    mia: personOf(tag, "Mia", "Chen", "mia"),
  };
  const lea: Person = { ...actors.lea, id: await ensureMember(admin, actors.lea, "lead") };
  const sia: Person = { ...actors.sia, id: await ensureMember(admin, actors.sia, "standard") };
  const leo: Person = { ...actors.leo, id: await ensureMember(admin, actors.leo, "standard") };
  const mia: Person = { ...actors.mia, id: await ensureMember(admin, actors.mia, "standard") };

  const names = {
    department: `Sales ${tag}`,
    marketing: `Marketing ${tag}`,
    support: `Support ${tag}`,
    content: `Content ${tag}`,
    project: `Portal ${tag}`,
  };
  const units = await listUnits(admin);
  const departmentId = await ensureUnit(admin, units, "department", names.department, null);
  const marketingId = await ensureUnit(admin, units, "team", names.marketing, departmentId);
  const supportId = await ensureUnit(admin, units, "team", names.support, departmentId);
  await clearInside(admin, marketingId);
  await clearInside(admin, supportId);
  await setMembers(admin, marketingId, [
    { userId: lea.id, role: "lead" },
    { userId: sia.id, role: "member" },
  ]);
  await setMembers(admin, supportId, []);
  return { tag, departmentId, marketingId, supportId, lea, sia, leo, mia, names };
}

/** Removes the team project `unitId` under `parentId` (its folders unlinked first); gone already is a no-op. */
export const removeProject = (admin: APIRequestContext, unitId: string, parentId: string) =>
  removeTeamProject(admin, { unitId, parentId, ownParent: false });

/**
 * Waits until `api`'s viewer may create a project on `deviceId` (`GET /work-projects/creation-targets`: online,
 * announcing project creation with its folder set up, and usable by them).
 */
export async function waitCreationTarget(api: APIRequestContext, deviceId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = await api.get("/api/v1/work-projects/creation-targets");
        if (!res.ok()) return false;
        const targets = WorkProjectCreationTargets.parse(await res.json());
        return targets.devices.some((d) => d.deviceId === deviceId && d.online);
      },
      { timeout: 30_000, message: "the device accepts project creation for this person" },
    )
    .toBe(true);
}

/**
 * Creates the team project `name` under `parentId` with an empty folder on `deviceId` as `api`'s viewer
 * (`POST /work-projects/creations`, D-07) and resolves with the project's unit id once the device reported the folder.
 */
export async function createProjectAs(
  api: APIRequestContext,
  input: { name: string; parentId: string; deviceId: string },
): Promise<string> {
  const creation = await parsed(
    "POST /api/v1/work-projects/creations",
    await api.post("/api/v1/work-projects/creations", { data: { ...input, source: { kind: "empty" } } }),
    WorkProjectCreation,
  );
  let unitId: string | null = null;
  await expect
    .poll(
      async () => {
        const now = await parsed(
          `GET /api/v1/work-projects/creations/${creation.id}`,
          await api.get(`/api/v1/work-projects/creations/${creation.id}`),
          WorkProjectCreation,
        );
        unitId = now.unitId;
        return now.state === "pending" ? "pending" : `${now.state}${now.error ? `:${now.error}` : ""}`;
      },
      { timeout: 60_000, intervals: [500, 1_000], message: `${input.name} is created on the device` },
    )
    .toBe("done");
  if (!unitId) throw new Error(`${input.name}: done without a project`);
  return unitId;
}

/**
 * The invitee's own browser (a fresh, signed-out context sized like the project) opens the invitation `link` on this
 * stack's web, joins with `person`'s name and password, and lands in the chat. The caller closes the context.
 */
export async function acceptInviteFresh(
  browser: Browser,
  link: string,
  person: { name: string; password: string },
  mobile: boolean,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}${new URL(link).pathname}`);
  const form = page.getByTestId("invite-form");
  await expect(form).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Your name").fill(person.name);
  await page.getByLabel("Choose a password").fill(person.password);
  await form.getByRole("button", { name: /join/i }).click();
  await expect(page).toHaveURL(/\/agent/, { timeout: 30_000 });
  return context;
}
