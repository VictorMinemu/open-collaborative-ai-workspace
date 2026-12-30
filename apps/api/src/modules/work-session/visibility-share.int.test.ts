import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import {
  createTeamProject,
  errorCode,
  grantWorkHost,
  invite,
  linkRepo,
  pairDevice,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0199: sharing a session with a colleague who can't use its project yet. Dee owns the laptop (never shared) with a
 * private folder ("garden"), a plain one ("notes") and one of the team project Campaign ("site"). Mo can use "garden"
 * and "notes"; Ígnacio López nothing; Zoe has no Work Zone. Ann is the admin. Olga is in another organization.
 */

let stack: TestStack;
let su: pg.Client;
let ann: TestClient;
let annId = "";
let dee: TestClient;
let deeId = "";
let mo: TestClient;
let moId = "";
let nacho: TestClient;
let nachoId = "";
let zoeId = "";
let olga: TestClient;
let olgaId = "";
let orgId = "";
let deviceId = "";
let device: FakeDevice;
let campaign = "";
const folder = { garden: "", notes: "", site: "" };
const session = { garden: "", other: "", notes: "", site: "" };

type Res = { status: number; body: Record<string, unknown> | null };
async function ok(res: Promise<Res>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return r.body as Record<string, any>;
}
const search = (as: TestClient, id: string, q = "") =>
  ok(
    as.request(
      "GET",
      `/api/v1/work-sessions/${id}/visibility/people${q ? `?q=${encodeURIComponent(q)}` : ""}`,
    ),
  );
const names = (rows: Array<{ name: string }>) => rows.map((r) => r.name);
const put = (as: TestClient, id: string, userIds: string[], shareProjectWith?: string[]) =>
  as.request("PUT", `/api/v1/work-sessions/${id}/visibility`, {
    kind: "people",
    userIds,
    ...(shareProjectWith ? { shareProjectWith } : {}),
  });
const reads = async (as: TestClient, id: string) =>
  (await as.request("GET", `/api/v1/work-sessions/${id}`)).status === 200;
const grants = async (projectId: string) =>
  (
    await su.query(
      "select principal_id, max_mode from app.project_grants where project_id = $1 and revoked_at is null order by created_at",
      [projectId],
    )
  ).rows as Array<{ principal_id: string; max_mode: string }>;
const audits = async (action: string, resourceId: string) =>
  (
    await su.query("select user_id, metadata from app.audit_events where action = $1 and resource_id = $2", [
      action,
      resourceId,
    ])
  ).rows as Array<{ user_id: string; metadata: Record<string, unknown> }>;
const kindOf = async (id: string) =>
  (await su.query("select visibility from app.work_sessions where id = $1", [id])).rows[0].visibility;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ann = new TestClient(stack.baseUrl);
  await ok(
    ann.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ann",
      email: "ann@example.test",
      password: "correct-horse-battery",
      orgName: "Sharing",
    }),
  );
  const me = await ok(ann.request("GET", "/api/v1/me"));
  annId = me.user.id;
  orgId = me.organization.id;
  ({ client: dee, userId: deeId } = await invite(stack, ann, "dee@example.test", "Dee", "developer"));
  ({ client: mo, userId: moId } = await invite(stack, ann, "mo@example.test", "Mo", "developer"));
  ({ client: nacho, userId: nachoId } = await invite(
    stack,
    ann,
    "nacho.dev@example.test",
    "Ígnacio López",
    "developer",
  ));
  ({ userId: zoeId } = await invite(stack, ann, "zoe@example.test", "Zoe", "developer"));
  ({ client: olga, userId: olgaId } = await invite(stack, ann, "olga@example.test", "Olga", "developer"));
  await moveToNewOrganization(su, olgaId, "developer");
  await ok(
    ann.request("PUT", "/api/v1/module-access", {
      subject: { kind: "user", userId: zoeId },
      module: "work_zone",
      scopeUnitId: null,
      enabled: false,
    }),
  );

  const paired = await pairDevice(stack, dee, "Dee laptop");
  deviceId = paired.deviceId;
  device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, { host: "desktop" });
  device.send({
    type: "projects.sync",
    projects: Object.keys(folder).map((name) => ({
      localId: name,
      name,
      gitRemote: null,
      defaultBranch: "main",
    })),
  });
  await device.next((f) => f.type === "projects.ack");
  for (const row of (await su.query("select id, local_id from app.projects where device_id = $1", [deviceId]))
    .rows)
    folder[row.local_id as keyof typeof folder] = row.id;
  await su.query("update app.projects set personal = true, created_by = $2 where id = $1", [
    folder.garden,
    deeId,
  ]);
  for (const id of [folder.garden, folder.notes])
    await ok(dee.request("PUT", `/api/v1/projects/${id}/grants/user/${moId}`, { maxMode: "acceptEdits" }));

  const project = await createTeamProject(stack, ann, {
    name: "Campaign",
    members: [{ userId: deeId }, { userId: moId, role: "lead" }],
  });
  campaign = project.unitId;
  await linkRepo(stack, {
    organizationId: orgId,
    unitId: campaign,
    projectId: folder.site,
    deviceId,
    linkedBy: annId,
  });
  session.garden = await startSession(dee, device, folder.garden, { title: "Beds" });
  session.other = await startSession(dee, device, folder.garden, { title: "Watering" });
  session.site = await startSession(dee, device, folder.site, { title: "Landing" });
  await grantWorkHost(stack, dee, {
    deviceId,
    projectId: folder.notes,
    runtime: "claude-code",
    maxMode: "default",
  });
  session.notes = await startSession(mo, device, folder.notes, { title: "Mo's notes" });
}, 240_000);

afterAll(async () => {
  device?.close();
  await su?.end();
  await stack?.stop();
});

describe("the people search offers colleagues without the project (ADR-0199)", () => {
  it("keeps the people who can use it apart from the colleagues who can't yet", async () => {
    const all = await search(dee, session.garden);
    expect(names(all.people)).toEqual(["Mo"]);
    expect(names(all.outside)).toEqual(["Ann", "Ígnacio López", "Zoe"]);
    expect(all.share).toEqual({ kind: "folder" });
    expect(JSON.stringify(all)).not.toContain("@example.test");
  });

  it("finds them by first name, surname, both in any order and e-mail, whatever the accents and case", async () => {
    for (const q of ["ignacio", "IGNACIO", "lópez", "lopez", "lopez ign", "nacho", "nacho.dev@example.test"])
      expect(names((await search(dee, session.garden, q)).outside), q).toEqual(["Ígnacio López"]);
    // The people who have it are found the same way; everyone's shared e-mail domain is not a match.
    expect(names((await search(dee, session.garden, "mo@example")).people)).toEqual(["Mo"]);
    expect((await search(dee, session.garden, "example")).outside).toEqual([]);
  });

  it("says who could not open the session even with the project", async () => {
    const { outside } = await search(dee, session.garden, "zoe");
    expect(outside).toEqual([{ userId: zoeId, name: "Zoe", avatarUrl: null, canOpen: false }]);
    expect((await search(dee, session.garden, "ignacio")).outside[0].canOpen).toBe(true);
  });

  it("names the owner of the computer to an editor who may not share the project", async () => {
    // Mo's own session in Dee's folder, and an admin.
    for (const editor of [mo, ann]) {
      const found = await search(editor, session.notes, "ignacio");
      expect(names(found.outside)).toEqual(["Ígnacio López"]);
      expect(found.share).toEqual({ kind: "device_owner", name: "Dee" });
    }
  });

  it("names who adds people to a team project, and whether the viewer may", async () => {
    const found = await search(dee, session.site, "ignacio");
    expect(found.people).toEqual([]);
    expect(names(found.outside)).toEqual(["Ígnacio López"]);
    expect(found.share).toEqual({ kind: "team", leads: ["Mo"], canAdd: false });
    expect((await search(ann, session.site, "ignacio")).share).toMatchObject({ kind: "team", canAdd: true });
  });

  it("a session not started yet answers the same", async () => {
    const path = `/api/v1/projects/${folder.garden}/audience/people?q=ignacio`;
    const found = await ok(dee.request("GET", path));
    expect(names(found.outside)).toEqual(["Ígnacio López"]);
    expect(found.share).toEqual({ kind: "folder" });
    expect((await ok(mo.request("GET", path))).share).toEqual({ kind: "device_owner", name: "Dee" });
  });

  it("never finds anyone of another organization, who reaches neither search", async () => {
    const found = await search(dee, session.garden, "olga");
    expect([...found.people, ...found.outside]).toEqual([]);
    for (const path of [
      `/api/v1/work-sessions/${session.garden}/visibility/people?q=ignacio`,
      `/api/v1/projects/${folder.garden}/audience/people?q=ignacio`,
    ])
      expect((await olga.request("GET", path)).status).toBe(404);
  });
});

describe("sharing the project and the session in one confirmed change (ADR-0199)", () => {
  it("refuses a colleague without the project unless the request says so, and changes nothing", async () => {
    const before = await grants(folder.garden);
    expect(errorCode(await put(dee, session.garden, [nachoId]))).toBe("audience_outside_project");
    expect(errorCode(await put(dee, session.garden, [nachoId], [moId]))).toBe("bad_request");
    expect(errorCode(await put(dee, session.garden, [nachoId, moId], [moId]))).toBe(
      "audience_outside_project",
    );
    expect(await grants(folder.garden)).toEqual(before);
    expect(await kindOf(session.garden)).toBe("project");
  });

  it("only the owner of the computer shares it: not another editor, an admin or a team project", async () => {
    for (const editor of [mo, ann])
      expect((await put(editor, session.notes, [nachoId], [nachoId])).status).toBe(403);
    expect(errorCode(await put(dee, session.site, [nachoId], [nachoId]))).toBe("project_linked");
    expect(await reads(nacho, session.notes)).toBe(false);
    expect(await reads(nacho, session.site)).toBe(false);
    expect((await grants(folder.notes)).map((g) => g.principal_id)).toEqual([moId]);
    expect(await grants(folder.site)).toEqual([]);
  });

  it("shares nothing with someone who could not open the session, or is in another organization", async () => {
    expect(errorCode(await put(dee, session.garden, [zoeId], [zoeId]))).toBe("audience_cannot_open");
    expect(errorCode(await put(dee, session.garden, [olgaId], [olgaId]))).toBe("unknown_principal");
    expect(
      (
        await olga.request("PUT", `/api/v1/work-sessions/${session.garden}/visibility`, {
          kind: "people",
          userIds: [olgaId],
          shareProjectWith: [olgaId],
        })
      ).status,
    ).toBe(404);
    expect((await grants(folder.garden)).map((g) => g.principal_id)).toEqual([moId]);
    expect(await audits("project.grant_added", folder.garden)).toHaveLength(1);
    expect(await kindOf(session.garden)).toBe("project");
  });

  it("gives exactly the folder at Ask first: they open the session, and both changes are audited", async () => {
    expect(await reads(nacho, session.garden)).toBe(false);
    // Mo already has the folder with a higher mode, which stays, although the request names him too.
    const changed = await ok(put(dee, session.garden, [moId, nachoId], [nachoId, moId]));
    expect(names(changed.visibility.people)).toEqual(["Ígnacio López", "Mo"]);
    expect(changed.visibility.people.every((p: { active: boolean }) => p.active)).toBe(true);
    expect(await reads(nacho, session.garden)).toBe(true);
    expect(await grants(folder.garden)).toEqual([
      { principal_id: moId, max_mode: "acceptEdits" },
      { principal_id: nachoId, max_mode: "default" },
    ]);
    const added = (await audits("project.grant_added", folder.garden)).at(-1);
    expect(added).toMatchObject({ user_id: deeId, metadata: { principalId: nachoId, maxMode: "default" } });
    expect(await audits("work_session.visibility_changed", session.garden)).toHaveLength(1);

    // What comes with it: the project's sessions open to everyone who uses it. Nothing else on the computer.
    expect(await reads(nacho, session.other)).toBe(true);
    expect(await reads(nacho, session.notes)).toBe(false);
    const listed = (await ok(nacho.request("GET", "/api/v1/projects"))).projects as Array<{ id: string }>;
    expect(listed.map((p) => p.id)).toEqual([folder.garden]);
    const found = await search(dee, session.garden, "ignacio");
    expect(names(found.people)).toEqual(["Ígnacio López"]);
    expect(found.outside).toEqual([]);
  });

  it("a person who uses the whole computer needs no folder of their own", async () => {
    await shareDevice(dee, deviceId, annId, "plan");
    const before = await grants(folder.notes);
    await ok(put(mo, session.notes, [annId]));
    expect(await grants(folder.notes)).toEqual(before);
  });
});
