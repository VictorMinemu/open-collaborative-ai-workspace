import { Buffer } from "node:buffer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventually, FakeDevice, type Frame } from "../../testing-device";
import { type Json, ok, type SkillsStack, startSkillsStack, syncCatalogFor } from "../../testing-skills";
import { CLAUDE_CATALOG, pairDevice } from "../../testing-workzone";
import { inflateEntry, readZipEntries } from "../assistant-import/zip-core.mjs";
import { type Catalog, catalogSkills } from "../skills";

/**
 * Phase 07.45-07 Task 3 (D-15, D-30; SKP-06): an installed catalog skill reaches a Work Zone session's skills bundle like
 * any released company skill. A session Ana starts on a device announcing `skills` carries the catalog skill she
 * installed (its synced version among the bundle's versions, its files as synced under the `ocw` plugin layout) and no
 * catalog skill she did not install. Organization B's sessions carry its own catalog rows, never organization A's.
 * Real PostgreSQL, Redis and Garage.
 *
 * Cast (testing-skills): Ana (organization A, developer here), Leo (organization B's admin). Devices: Ana's Mac with
 * `notes`, Leo's Mac with `leo-notes`, both announcing `skills`.
 */

type Cmd = Frame & { id: string; payload: Json; sessionId: string };
type SkillsField = { bundleId: string; sha256: string; names: string[] };

const NAME = "meeting-notes";

let s: SkillsStack;
let catalog: Catalog;
let anaDevice: FakeDevice;
let leoDevice: FakeDevice;
let notesId: string;
let leoNotesId: string;
/** meeting-notes in each organization: its row and its synced stable version. */
const rowOf: Record<"orgA" | "orgB", { id: string; versionId: string }> = {
  orgA: { id: "", versionId: "" },
  orgB: { id: "", versionId: "" },
};

async function connectWithSkills(baseUrl: string, deviceToken: string): Promise<FakeDevice> {
  const d = await FakeDevice.openPaired(baseUrl, deviceToken);
  d.send({
    type: "hello",
    protocolVersion: 1,
    device: { name: "Test Mac", platform: "darwin", daemonVersion: "0.0.0-test" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    skills: 1,
  });
  await d.next((f) => f.type === "welcome");
  return d;
}

async function announce(device: FakeDevice, deviceId: string, localId: string): Promise<string> {
  device.send({
    type: "projects.sync",
    projects: [{ localId, name: localId, gitRemote: null, defaultBranch: "main" }],
  });
  await device.next((f) => f.type === "projects.ack");
  device.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await s.su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return ((r.rows[0]?.runtime_catalog as unknown[] | null) ?? []).length === 1;
  });
  const rows = await s.su.query("select id from app.projects where device_id = $1 and local_id = $2", [
    deviceId,
    localId,
  ]);
  return rows.rows[0].id as string;
}

async function startOn(as: SkillsStack["ana"], device: FakeDevice, projectId: string): Promise<SkillsField> {
  const res = await ok(as.request("POST", "/api/v1/work-sessions", { projectId }));
  const sessionId = res.id as string;
  const frame = (await device.command("session.start", sessionId)) as Cmd;
  device.ack(frame.id);
  device.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${sessionId}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(sessionId, { type: "session.state", status: "idle" });
  const skills = frame.payload.skills as SkillsField | undefined;
  if (!skills) throw new Error("the session carries no skills bundle");
  return skills;
}

async function bundleRow(bundleId: string) {
  return (
    await s.su.query(
      "select organization_id, sha256, object_key, version_ids::text[] as version_ids from app.skill_bundles where id = $1",
      [bundleId],
    )
  ).rows[0] as { organization_id: string; sha256: string; object_key: string; version_ids: string[] };
}

async function archiveOf(bundleId: string): Promise<Map<string, string>> {
  const row = await bundleRow(bundleId);
  const storage = s.stack.built.storage;
  if (!storage) throw new Error("no storage");
  const head = await storage.head(row.object_key);
  if (!head) throw new Error("no bundle object");
  const data = Buffer.from(await storage.rangeGet(row.object_key, head.size));
  const out = new Map<string, string>();
  for (const entry of readZipEntries(data, { entries: 10_000 })) {
    out.set(entry.name, inflateEntry(data, entry).toString("utf8"));
  }
  return out;
}

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  // Pairing a device is developer and up (`device.pair`).
  await s.su.query(
    "update app.org_members set role = 'developer' where organization_id = $1 and user_id = $2",
    [s.orgA, s.anaId],
  );
  catalog = await catalogSkills();
  for (const [key, org] of [
    ["orgA", s.orgA],
    ["orgB", s.orgB],
  ] as const) {
    await syncCatalogFor(s, org);
    const row = (
      await s.su.query(
        "select id, stable_version_id from app.skills where organization_id = $1 and catalog_key = $2",
        [org, NAME],
      )
    ).rows[0] as Json;
    rowOf[key] = { id: row.id, versionId: row.stable_version_id };
  }
  await ok(s.ana.request("POST", `/api/v1/skills/${rowOf.orgA.id}/install`, {}));
  await ok(s.leo.request("POST", `/api/v1/skills/${rowOf.orgB.id}/install`, {}));

  const anaPaired = await pairDevice(s.stack, s.ana, "Ana's Mac");
  anaDevice = await connectWithSkills(s.stack.baseUrl, anaPaired.token);
  notesId = await announce(anaDevice, anaPaired.deviceId, "notes");
  const leoPaired = await pairDevice(s.stack, s.leo, "Leo's Mac");
  leoDevice = await connectWithSkills(s.stack.baseUrl, leoPaired.token);
  leoNotesId = await announce(leoDevice, leoPaired.deviceId, "leo-notes");
}, 300_000);

afterAll(async () => {
  for (const d of [anaDevice, leoDevice]) await d?.close().catch(() => {});
  await s?.stop();
});

describe("an installed catalog skill in a Work Zone session's bundle (D-15)", () => {
  it("Ana's session carries the installed catalog skill with its files as synced, and no uninstalled one", async () => {
    const skills = await startOn(s.ana, anaDevice, notesId);
    expect(skills.names).toContain(NAME);
    const others = [...catalog.skills.keys()].filter((n) => n !== NAME);
    for (const name of others) expect(skills.names, name).not.toContain(name);

    const row = await bundleRow(skills.bundleId);
    expect(row.organization_id).toBe(s.orgA);
    expect(row.sha256).toBe(skills.sha256);
    expect(row.version_ids).toContain(rowOf.orgA.versionId);
    const version = (
      await s.su.query("select manifest_sha256, origin from app.skill_versions where id = $1", [
        rowOf.orgA.versionId,
      ])
    ).rows[0] as Json;
    expect(version).toEqual({ manifest_sha256: catalog.skills.get(NAME)?.manifestSha256, origin: "catalog" });

    const files = await archiveOf(skills.bundleId);
    const shipped = catalog.skills.get(NAME);
    for (const f of shipped?.files ?? []) {
      expect(files.has(`ocw/skills/${NAME}/${f.path}`), f.path).toBe(true);
    }
    const md = files.get(`ocw/skills/${NAME}/SKILL.md`) ?? "";
    expect(md).toContain(`name: ${NAME}`);
    expect(md).toContain("# Meeting notes");
    for (const name of others) {
      expect(
        [...files.keys()].some((k) => k.startsWith(`ocw/skills/${name}/`)),
        name,
      ).toBe(false);
    }
  });

  it("orgB: Leo's session carries his own organization's catalog row, never organization A's", async () => {
    expect(rowOf.orgB.id).not.toBe(rowOf.orgA.id);
    const skills = await startOn(s.leo, leoDevice, leoNotesId);
    expect(skills.names).toContain(NAME);
    const row = await bundleRow(skills.bundleId);
    expect(row.organization_id).toBe(s.orgB);
    expect(row.version_ids).toContain(rowOf.orgB.versionId);
    expect(row.version_ids).not.toContain(rowOf.orgA.versionId);
    const foreign = await s.su.query(
      "select count(*)::int as n from app.skill_versions where id = any($1::uuid[]) and organization_id <> $2",
      [row.version_ids, s.orgB],
    );
    expect(foreign.rows[0].n).toBe(0);
  });
});
