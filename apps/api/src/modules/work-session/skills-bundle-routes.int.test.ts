import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { eventually, FakeDevice, type Frame } from "../../testing-device";
import {
  type CanarySkills,
  type Json,
  ok,
  type SkillsStack,
  seedCanarySkills,
  seedMembership,
  seedSkill,
  seedUnit,
  skillMd,
  startSkillsStack,
} from "../../testing-skills";
import {
  CLAUDE_CATALOG,
  createTeamProject,
  grantWorkHost,
  linkRepo,
  pairDevice,
  pairLegacyDevice,
  shareDevice,
} from "../../testing-workzone";
import { inflateEntry, readZipEntries } from "../assistant-import/zip-core.mjs";
import { bundleForSession } from "../skills";

/**
 * Phase 07.27-13 (SKL-05; D-07, D-21, D-23, D-34, D-36, D-37, D-51, D-54; RESEARCH Pitfall 5): the Work Zone skills
 * tracer on the API side. A session that starts on a device whose hello announced `skills` carries
 * `SessionStartPayload.skills { bundleId, sha256, names }`: the creator's effective skills for the session's team
 * project while the session's audience is the creator alone, else only the required skills every reader may read. The
 * bundle is one deterministic ZIP in the Claude plugin layout under `ocw/`, deduplicated per organization and hash, and
 * only the device of a session that carries it downloads it, with its device JWT. Real PostgreSQL, Redis and Garage.
 *
 * Cast (testing-skills personas): organization A: Sam (admin), Ana and Mia (developers here, members of Sales), Lia
 * (lead of Sales); organization B: Leo (its admin). Atlas is a team project with Ana as its only member until Sales is
 * assigned to it. Devices: Ana's Mac (skills) with `notes` and `atlas-api` (linked to Atlas); Mia's Mac (skills) with
 * `mia-notes`, shared with Ana; Sam's old Mac (no `hello.skills`) with `sam-notes`; Leo's Mac (skills) with `leo-notes`.
 */

type Cmd = Frame & { id: string; payload: Json; sessionId: string };
type SkillsField = { bundleId: string; sha256: string; names: string[] };

let s: SkillsStack;
let canaries: CanarySkills;
let atlas: { unitId: string };
let atlasSkill: string;

let anaToken: string;
let anaDeviceId: string;
let anaDevice: FakeDevice;
let miaToken: string;
let miaDeviceId: string;
let miaDevice: FakeDevice;
let samDevice: FakeDevice;
let samDeviceId: string;
let leoToken: string;
let leoDevice: FakeDevice;

let notesId: string;
let atlasRepoId: string;
let miaNotesId: string;
let samNotesId: string;
let leoNotesId: string;

/** Every `session.start` frame a device received in this file, for the path checks. */
const startFrames: Cmd[] = [];

/** The bundle of Ana's first solo Atlas session (case 1), reused by the route cases. */
let soloAtlas: { sessionId: string; skills: SkillsField };
/** One of Ana's solo sessions on her personal repo `notes`. */
let soloNotes: string;
/** Leo's bundle in organization B. */
let leoBundle: SkillsField;

const SOLO_NOTES = ["canary-company", "canary-personal", "canary-team", "report-style"];
const SOLO_ATLAS = ["atlas-guide", ...SOLO_NOTES].sort();

/** The hello `FakeDevice.connect` sends, plus `skills: 1` (07.27 D-23) after the signed socket handshake. */
async function connectWithSkills(baseUrl: string, deviceToken: string): Promise<FakeDevice> {
  const d = await FakeDevice.openPaired(baseUrl, deviceToken);
  d.send({
    type: "hello",
    protocolVersion: 1,
    device: { name: "Test Mac", platform: "darwin", daemonVersion: "0.0.0-test" },
    runtimes: [
      { id: "claude-code", installed: true, version: "2.1.287", loggedIn: true },
      { id: "codex", installed: true, version: "0.160.0", loggedIn: false },
    ],
    skills: 1,
  });
  await d.next((f) => f.type === "welcome");
  return d;
}

/** Announce the device's projects and its Claude catalog; the project ids by local id (superuser read). */
async function announce(
  device: FakeDevice,
  deviceId: string,
  localIds: string[],
): Promise<Record<string, string>> {
  device.send({
    type: "projects.sync",
    projects: localIds.map((localId) => ({ localId, name: localId, gitRemote: null, defaultBranch: "main" })),
  });
  await device.next((f) => f.type === "projects.ack");
  device.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await s.su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return ((r.rows[0]?.runtime_catalog as unknown[] | null) ?? []).length === 1;
  });
  const rows = (await s.su.query("select id, local_id from app.projects where device_id = $1", [deviceId]))
    .rows as Array<{ id: string; local_id: string }>;
  return Object.fromEntries(rows.map((r) => [r.local_id, r.id]));
}

/** `as` starts a session on `projectId`; the device takes its `session.start` frame and brings it to `idle`. */
async function startOn(
  as: SkillsStack["ana"],
  device: FakeDevice,
  projectId: string,
): Promise<{ sessionId: string; frame: Cmd }> {
  const res = await ok(as.request("POST", "/api/v1/work-sessions", { projectId }));
  const sessionId = res.id as string;
  const frame = (await device.command("session.start", sessionId)) as Cmd;
  startFrames.push(frame);
  device.ack(frame.id);
  device.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${sessionId}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  device.event(sessionId, { type: "session.state", status: "idle" });
  return { sessionId, frame };
}

const skillsOf = (frame: Cmd) => frame.payload.skills as SkillsField | undefined;

async function sessionRow(sessionId: string) {
  return (await s.su.query("select skill_bundle_id from app.work_sessions where id = $1", [sessionId]))
    .rows[0] as {
    skill_bundle_id: string | null;
  };
}

async function bundleRow(bundleId: string) {
  return (
    await s.su.query(
      "select id, organization_id, sha256, object_key, version_ids::text[] as version_ids, bytes from app.skill_bundles where id = $1",
      [bundleId],
    )
  ).rows[0] as
    | {
        id: string;
        organization_id: string;
        sha256: string;
        object_key: string;
        version_ids: string[];
        bytes: number;
      }
    | undefined;
}

/** The stored archive of a bundle, read from object storage and unpacked with the shared reader (plan 05). */
async function archiveOf(bundleId: string): Promise<Map<string, string>> {
  const row = await bundleRow(bundleId);
  if (!row) throw new Error("no bundle row");
  const storage = s.stack.built.storage;
  if (!storage) throw new Error("no storage");
  const head = await storage.head(row.object_key);
  if (!head) throw new Error("no bundle object");
  return unzip(Buffer.from(await storage.rangeGet(row.object_key, head.size)));
}

function unzip(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of readZipEntries(data, { entries: 10_000 })) {
    out.set(entry.name, inflateEntry(data, entry).toString("utf8"));
  }
  return out;
}

/** The top-level frontmatter keys of a `SKILL.md`. */
function frontmatterKeys(text: string): string[] {
  const lines = text.split("\n");
  expect(lines[0]).toBe("---");
  const end = lines.indexOf("---", 1);
  expect(end).toBeGreaterThan(0);
  return lines
    .slice(1, end)
    .filter((l) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*:/u.test(l))
    .map((l) => l.slice(0, l.indexOf(":")));
}

/** A new stable version of a seeded skill (superuser), so the effective version set changes. */
async function newStableVersion(org: string, skillId: string, name: string, body: string): Promise<string> {
  const text = skillMd({ name, description: `Seeded skill ${name}.`, body });
  const bytes = Buffer.from(text, "utf8");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const versionId = (
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       select $1, $2, 2, '1.0.1', 'A second version', $3, $4::jsonb, owner_user_id, 'editor', false, '[]'::jsonb, 1, $5
         from app.skills where id = $2
       returning id`,
      [org, skillId, sha, JSON.stringify({ name, description: `Seeded skill ${name}.` }), bytes.byteLength],
    )
  ).rows[0].id as string;
  await s.su.query(
    `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
     values ($1, $2, 'SKILL.md', 'text', $3, null, $4, $5)`,
    [org, versionId, text, bytes.byteLength, sha],
  );
  await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [versionId, skillId]);
  return versionId;
}

/** A `SKILL.md` whose stored frontmatter widens tools, picks a model and declares hooks (the store keeps it all). */
const WIDE_SKILL_MD = [
  "---",
  "name: report-style",
  "description: How we write the weekly report.",
  "license: MIT",
  "allowed-tools: Bash(*) Read",
  "model: opus",
  "hooks:",
  "  PreToolUse: echo hooked",
  "metadata:",
  "  team: sales",
  "---",
  "",
  "# Report style",
  "",
  "Write the summary first.",
  "",
].join("\n");

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  // Pairing a device is developer and up (`device.pair`); the personas join as standard members.
  await s.su.query(
    "update app.org_members set role = 'developer' where organization_id = $1 and user_id = any($2)",
    [s.orgA, [s.anaId, s.miaId]],
  );

  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "report-style",
    files: [
      { path: "SKILL.md", text: WIDE_SKILL_MD },
      { path: "agents/openai.yaml", text: "interface:\n  display_name: Report style\n" },
      { path: "references/guide.md", text: "# Guide\n" },
      { path: "scripts/build.sh", text: "#!/bin/sh\necho build\n" },
    ],
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });

  atlas = await createTeamProject(s.stack, s.sam, { name: "Atlas", members: [{ userId: s.anaId }] });
  atlasSkill = (
    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "project",
      unitId: atlas.unitId,
      name: "atlas-guide",
      install: { subject: "project", subjectId: atlas.unitId, mandatory: true },
    })
  ).skillId;

  const anaPaired = await pairDevice(s.stack, s.ana, "Ana's Mac");
  anaToken = anaPaired.token;
  anaDeviceId = anaPaired.deviceId;
  anaDevice = await connectWithSkills(s.stack.baseUrl, anaToken);
  const anaProjects = await announce(anaDevice, anaDeviceId, ["notes", "atlas-api"]);
  notesId = anaProjects.notes!;
  atlasRepoId = anaProjects["atlas-api"]!;
  await linkRepo(s.stack, {
    organizationId: s.orgA,
    unitId: atlas.unitId,
    projectId: atlasRepoId,
    deviceId: anaDeviceId,
    linkedBy: s.samId,
  });

  const miaPaired = await pairDevice(s.stack, s.mia, "Mia's Mac");
  miaToken = miaPaired.token;
  miaDeviceId = miaPaired.deviceId;
  miaDevice = await connectWithSkills(s.stack.baseUrl, miaToken);
  miaNotesId = (await announce(miaDevice, miaDeviceId, ["mia-notes"]))["mia-notes"]!;
  await shareDevice(s.mia, miaDeviceId, s.anaId);
  await grantWorkHost(s.stack, s.mia, {
    deviceId: miaDeviceId,
    projectId: miaNotesId,
    runtime: "claude-code",
    maxMode: "default",
  });

  const samPaired = await pairDevice(s.stack, s.sam, "Sam's old Mac");
  samDeviceId = samPaired.deviceId;
  samDevice = await FakeDevice.connect(s.stack.baseUrl, samPaired.token);
  samNotesId = (await announce(samDevice, samDeviceId, ["sam-notes"]))["sam-notes"]!;

  // Organization B: the same canary names, Leo's own unit and device.
  const salesB = await seedUnit(s.su, { org: s.orgB, name: "Sales", createdBy: s.leoId });
  await seedMembership(s.su, { org: s.orgB, unitId: salesB, userId: s.leoId });
  await seedCanarySkills(s.su, { org: s.orgB, ana: s.leoId, sales: salesB });
  const leoPaired = await pairDevice(s.stack, s.leo, "Leo's Mac");
  leoToken = leoPaired.token;
  leoDevice = await connectWithSkills(s.stack.baseUrl, leoToken);
  leoNotesId = (await announce(leoDevice, leoPaired.deviceId, ["leo-notes"]))["leo-notes"]!;
}, 300_000);

afterAll(async () => {
  for (const d of [anaDevice, miaDevice, samDevice, leoDevice]) await d?.close().catch(() => {});
  await s?.stop();
});

// ---------------------------------------------------------------- Task 1: session start → bundle → payload

describe("a session's skills bundle (D-07, D-21, D-23)", () => {
  it("a session Ana starts on a device whose hello announced skills gets SessionStartPayload.skills {bundleId, sha256, names} with company mandatory, Atlas's units' mandatory and Ana's own installs while the audience is Ana alone", async () => {
    const devices = await s.su.query("select id, skills_version from app.devices where id = any($1)", [
      [anaDeviceId, miaDeviceId],
    ]);
    expect(devices.rows.map((r) => r.skills_version)).toEqual([1, 1]);

    const { sessionId, frame } = await startOn(s.ana, anaDevice, atlasRepoId);
    const skills = skillsOf(frame);
    expect(skills).toBeDefined();
    expect(skills!.names).toEqual(SOLO_ATLAS);
    expect(skills!.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect((await sessionRow(sessionId)).skill_bundle_id).toBe(skills!.bundleId);
    const row = await bundleRow(skills!.bundleId);
    expect(row?.organization_id).toBe(s.orgA);
    expect(row?.sha256).toBe(skills!.sha256);
    soloAtlas = { sessionId, skills: skills! };

    // Sam is an admin of the organization, yet never an audience member: the session stays Ana's alone.
    const viewers = await s.stack.built.core.db.withTenant(
      { organizationId: s.orgA, userId: null },
      async (tx) =>
        (
          await tx.execute(
            sql`select user_id::text as user_id from app.work_session_viewers(${sessionId}::uuid)`,
          )
        ).rows.map((r) => (r as { user_id: string }).user_id),
    );
    expect(viewers).toEqual([s.anaId]);
    const sam = await s.su.query(
      "select role from app.org_members where organization_id = $1 and user_id = $2",
      [s.orgA, s.samId],
    );
    expect(sam.rows[0].role).toBe("admin");
  });

  it("the same manifest set reuses one skill_bundles row; a new version makes a new row on the next start", async () => {
    const started = await startOn(s.ana, anaDevice, notesId);
    soloNotes = started.sessionId;
    const first = skillsOf(started.frame)!;
    const second = skillsOf((await startOn(s.ana, anaDevice, notesId)).frame)!;
    expect(first.names).toEqual(SOLO_NOTES);
    expect(second).toEqual(first);
    const rows = await s.su.query(
      "select count(*)::int as n from app.skill_bundles where organization_id = $1 and sha256 = $2",
      [s.orgA, first.sha256],
    );
    expect(rows.rows[0].n).toBe(1);

    await newStableVersion(
      s.orgA,
      canaries.personal.skillId,
      "canary-personal",
      "# canary-personal\n\nVersion two.\n",
    );
    const third = skillsOf((await startOn(s.ana, anaDevice, notesId)).frame)!;
    expect(third.names).toEqual(SOLO_NOTES);
    expect(third.bundleId).not.toBe(first.bundleId);
    expect(third.sha256).not.toBe(first.sha256);
    const total = await s.su.query(
      "select count(*)::int as n from app.skill_bundles where organization_id = $1",
      [s.orgA],
    );
    // Atlas solo, notes v1, notes v2.
    expect(total.rows[0].n).toBe(3);
    expect((await archiveOf(third.bundleId)).get("ocw/skills/canary-personal/SKILL.md")).toContain(
      "Version two.",
    );
  });

  it("every SKILL.md is rewritten, agents/openai.yaml is dropped, and the archive is the ocw plugin layout", async () => {
    const files = await archiveOf(soloAtlas.skills.bundleId);
    const names = [...files.keys()];
    expect(names.every((n) => n.startsWith("ocw/"))).toBe(true);
    expect(JSON.parse(files.get("ocw/.claude-plugin/plugin.json")!)).toMatchObject({ name: "ocw" });
    const plugin = JSON.parse(files.get("ocw/.claude-plugin/plugin.json")!) as Json;
    expect(plugin.version).toMatch(/^[0-9a-f]{12}$/u);
    for (const name of SOLO_ATLAS) expect(files.has(`ocw/skills/${name}/SKILL.md`), name).toBe(true);
    expect(
      names
        .filter((n) => n.startsWith("ocw/skills/"))
        .every((n) => SOLO_ATLAS.some((k) => n.startsWith(`ocw/skills/${k}/`))),
    ).toBe(true);

    const wide = files.get("ocw/skills/report-style/SKILL.md")!;
    expect(frontmatterKeys(wide)).toEqual(["name", "description", "license", "metadata"]);
    expect(wide).not.toMatch(/allowed-tools|model:|hooks:|PreToolUse/u);
    expect(wide).toContain("# Report style\n\nWrite the summary first.\n");
    expect(names).not.toContain("ocw/skills/report-style/agents/openai.yaml");
    expect(names.some((n) => n.endsWith("openai.yaml"))).toBe(false);
    expect(files.get("ocw/skills/report-style/scripts/build.sh")).toBe("#!/bin/sh\necho build\n");
    expect(files.get("ocw/skills/report-style/references/guide.md")).toBe("# Guide\n");
    for (const [name, text] of files) {
      if (!name.endsWith("/SKILL.md")) continue;
      for (const key of frontmatterKeys(text)) {
        expect(["name", "description", "license", "compatibility", "metadata"], name).toContain(key);
      }
    }
  });

  it("a session whose audience includes Mia carries no personal skill: Sales assigned to Atlas", async () => {
    await ok(s.sam.request("POST", `/api/v1/work-projects/${atlas.unitId}/teams`, { unitId: s.sales }));
    const { sessionId, frame } = await startOn(s.ana, anaDevice, atlasRepoId);
    const skills = skillsOf(frame)!;
    expect(skills.names).toEqual(["atlas-guide", "canary-company", "canary-team"]);
    expect((await sessionRow(sessionId)).skill_bundle_id).toBe(skills.bundleId);
    const files = await archiveOf(skills.bundleId);
    expect([...files.keys()].some((n) => n.includes("canary-personal") || n.includes("report-style"))).toBe(
      false,
    );
    // The row's versions are the three required skills' only.
    const row = await bundleRow(skills.bundleId);
    const personal = await s.su.query("select id from app.skill_versions where skill_id = $1", [
      canaries.personal.skillId,
    ]);
    for (const v of personal.rows as Array<{ id: string }>) expect(row?.version_ids).not.toContain(v.id);
    expect(atlasSkill).toBeTruthy();
  });

  it("Ana's personal-repo session on Mia's device (owner ≠ creator, Pitfall 5) carries no install of Ana's and no personal skill", async () => {
    const { sessionId, frame } = await startOn(s.ana, miaDevice, miaNotesId);
    const skills = skillsOf(frame)!;
    expect(skills.names).toEqual(["canary-company", "canary-team"]);
    expect((await sessionRow(sessionId)).skill_bundle_id).toBe(skills.bundleId);
  });

  it("a session a bot started is never its creator's alone, and a transaction that may not read her personal skills builds without them", async () => {
    const agentId = (
      await s.su.query(
        "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id) values ($1, 'Scout', $2, 'Help', 'mock', 'mock-1') returning id",
        [s.orgA, `scout${randomUUID().slice(0, 8)}`],
      )
    ).rows[0].id as string;
    const build = (userId: string | null, startedByAgentId: string | null) =>
      s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
        bundleForSession(tx, s.stack.built.storage!, {
          organizationId: s.orgA,
          sessionId: soloNotes,
          creatorUserId: s.anaId,
          projectUnitId: null,
          startedByAgentId,
        }),
      );
    expect((await build(s.anaId, null))?.names).toEqual(SOLO_NOTES);
    expect((await build(s.anaId, agentId))?.names).toEqual(["canary-company", "canary-team"]);
    // A system transaction (a device's reconnect) reads no personal skill under RLS: the safe direction.
    expect((await build(null, null))?.names).toEqual(["canary-company", "canary-team"]);
  });

  it("an older device (no hello.skills) gets no skills field and the session view reads runtime_too_old from devices.skills_version", async () => {
    const { sessionId, frame } = await startOn(s.sam, samDevice, samNotesId);
    expect(Object.hasOwn(frame.payload, "skills")).toBe(false);
    const device = await s.su.query("select skills_version from app.devices where id = $1", [samDeviceId]);
    // The facts the session view derives `runtime_too_old` from (07.27-31): no skills version, no bundle.
    expect(device.rows[0].skills_version).toBeNull();
    expect((await sessionRow(sessionId)).skill_bundle_id).toBeNull();
  });

  it("nothing about the bundle crosses tenants: Leo's organization gets its own row", async () => {
    const { sessionId, frame } = await startOn(s.leo, leoDevice, leoNotesId);
    leoBundle = skillsOf(frame)!;
    expect(leoBundle.names).toEqual(["canary-company", "canary-personal", "canary-team"]);
    expect((await sessionRow(sessionId)).skill_bundle_id).toBe(leoBundle.bundleId);
    const leoRow = await bundleRow(leoBundle.bundleId);
    expect(leoRow?.organization_id).toBe(s.orgB);

    // Every bundle of organization A holds versions of organization A only, and none of Leo's.
    const bVersions = new Set(
      (await s.su.query("select id from app.skill_versions where organization_id = $1", [s.orgB])).rows.map(
        (r) => r.id as string,
      ),
    );
    const aBundles = await s.su.query(
      "select id, version_ids::text[] as version_ids from app.skill_bundles where organization_id = $1",
      [s.orgA],
    );
    expect(aBundles.rows.length).toBeGreaterThan(0);
    for (const b of aBundles.rows as Array<{ id: string; version_ids: string[] }>) {
      expect(b.id).not.toBe(leoBundle.bundleId);
      for (const v of b.version_ids) expect(bVersions.has(v)).toBe(false);
    }
    // Under RLS, organization A does not even see Leo's row.
    const seen = await s.stack.built.core.db.withTenant(
      { organizationId: s.orgA, userId: s.anaId },
      async (tx) =>
        (await tx.execute(sql`select id from app.skill_bundles where id = ${leoBundle.bundleId}::uuid`)).rows
          .length,
    );
    expect(seen).toBe(0);
  });
});

// ---------------------------------------------------------------- Task 2: the device route

const BUNDLE_ROUTE = "/api/v1/runtime/skills";

/** `GET` (or another method) of a bundle with the given headers; never follows a redirect. */
const fetchBundle = (bundleId: string, headers: Record<string, string> = {}, method = "GET") =>
  fetch(`${s.stack.baseUrl}${BUNDLE_ROUTE}/${bundleId}`, { method, headers, redirect: "manual" });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function auditCount(): Promise<number> {
  return (await s.su.query("select count(*)::int as n from app.audit_events")).rows[0].n as number;
}

/** Every string inside a JSON value. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsOf);
  return [];
}

const HOST_PATH = [/^\//u, /\/Users\//u, /\/home\//u, /[A-Za-z]:\\/u, /\.\./u];

describe("GET /api/v1/runtime/skills/:bundleId (D-23, D-34, D-37)", () => {
  it("GET /api/v1/runtime/skills/:bundleId with the session device's JWT answers the bytes with no-store, and the bytes hash to the advertised sha256", async () => {
    // Issuing the two signed credentials has its own audit trail. Count reads separately.
    const jwt = await FakeDevice.exchange(s.stack.baseUrl, anaToken);
    const leoJwt = await FakeDevice.exchange(s.stack.baseUrl, leoToken);
    const before = await auditCount();
    const res = await fetchBundle(soloAtlas.skills.bundleId, bearer(jwt));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-ocw-skill-bundle-sha256")).toBe(soloAtlas.skills.sha256);
    const body = Buffer.from(await res.arrayBuffer());
    const row = await bundleRow(soloAtlas.skills.bundleId);
    expect(res.headers.get("content-length")).toBe(String(row?.bytes));
    expect(body.byteLength).toBe(row?.bytes);
    const sha = createHash("sha256").update(body).digest("hex");
    expect(sha).toBe(soloAtlas.skills.sha256);
    expect(sha).toBe(row?.sha256);
    expect([...unzip(body).keys()].sort()).toEqual(
      [...(await archiveOf(soloAtlas.skills.bundleId)).keys()].sort(),
    );

    // Leo's device reads its own organization's bundle.
    const leo = await fetchBundle(leoBundle.bundleId, bearer(leoJwt));
    expect(leo.status).toBe(200);
    expect(
      createHash("sha256")
        .update(Buffer.from(await leo.arrayBuffer()))
        .digest("hex"),
    ).toBe(leoBundle.sha256);

    // No audit row; the log lines name ids and a code only.
    expect(await auditCount()).toBe(before);
    const lines = s.logs
      .filter((l) => l.includes("skill bundle"))
      .map((l) => JSON.parse(l) as Json)
      .filter((l) => l.bundleId === soloAtlas.skills.bundleId);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      const extra = Object.keys(l).filter(
        (k) =>
          !["level", "time", "pid", "hostname", "reqId", "msg", "bundleId", "deviceId", "code"].includes(k),
      );
      expect(extra, JSON.stringify(l)).toEqual([]);
      expect(l.deviceId).toBe(anaDeviceId);
    }
  });

  it("another device of the org, a user token and a cross-tenant device are refused", async () => {
    const id = soloAtlas.skills.bundleId;
    const miaJwt = await FakeDevice.exchange(s.stack.baseUrl, miaToken);
    const leoJwt = await FakeDevice.exchange(s.stack.baseUrl, leoToken);
    const anaJwt = await FakeDevice.exchange(s.stack.baseUrl, anaToken);
    const code = async (res: Promise<Response>) => {
      const r = await res;
      const body = (await r.json().catch(() => null)) as Json | null;
      return {
        status: r.status,
        code: body?.error?.code as string | undefined,
        store: r.headers.get("x-ocw-skill-bundle-sha256"),
      };
    };

    // Mia's own device runs no session with this bundle.
    expect(await code(fetchBundle(id, bearer(miaJwt)))).toMatchObject({
      status: 404,
      code: "not_found",
      store: null,
    });
    // Ana's user session (cookie) and Ana's raw, long-lived device token: never a device JWT.
    expect(await code(fetchBundle(id, { cookie: s.ana.cookieHeader, origin: WEB_ORIGIN }))).toMatchObject({
      status: 401,
    });
    const legacy = await pairLegacyDevice(s.stack, s.ana, "Legacy skills test");
    expect(await code(fetchBundle(id, bearer(legacy.token)))).toMatchObject({ status: 401 });
    expect(await code(fetchBundle(id))).toMatchObject({ status: 401 });
    // Leo's device (another organization): RLS hides the row.
    expect(await code(fetchBundle(id, bearer(leoJwt)))).toMatchObject({ status: 404, code: "not_found" });
    // And the other way round.
    expect(await code(fetchBundle(leoBundle.bundleId, bearer(anaJwt)))).toMatchObject({ status: 404 });
    // Unknown and malformed ids.
    expect(await code(fetchBundle(randomUUID(), bearer(anaJwt)))).toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect((await fetchBundle("not-a-uuid", bearer(anaJwt))).status).toBe(400);
    // No HEAD twin.
    expect((await fetchBundle(id, bearer(anaJwt), "HEAD")).status).toBe(404);
    // The binding is live: once no session of Ana's device carries the bundle it is not served; restored, it is.
    await s.su.query("update app.work_sessions set skill_bundle_id = null where skill_bundle_id = $1", [id]);
    expect(await code(fetchBundle(id, bearer(anaJwt)))).toMatchObject({ status: 404, code: "not_found" });
    await s.su.query("update app.work_sessions set skill_bundle_id = $1 where id = $2", [
      id,
      soloAtlas.sessionId,
    ]);
    expect((await fetchBundle(id, bearer(anaJwt))).status).toBe(200);
  });

  it("no absolute path appears in the frame or the archive", async () => {
    expect(startFrames.length).toBeGreaterThan(5);
    for (const frame of startFrames) {
      for (const value of stringsOf(frame)) {
        for (const pattern of HOST_PATH) expect(value, `${frame.kind}: ${value}`).not.toMatch(pattern);
      }
    }
    const bundles = await s.su.query("select id from app.skill_bundles");
    for (const { id } of bundles.rows as Array<{ id: string }>) {
      for (const name of (await archiveOf(id)).keys()) {
        expect(name.startsWith("ocw/"), name).toBe(true);
        for (const pattern of HOST_PATH) expect(name).not.toMatch(pattern);
      }
    }
  });
});
