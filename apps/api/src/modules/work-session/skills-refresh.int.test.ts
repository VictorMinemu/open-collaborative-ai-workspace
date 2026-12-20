import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { WORK_SESSION_GRAINS as G, SKILLS_PENDING_CODE, SKILLS_PENDING_TEXT } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventually, FakeDevice, type Frame, sleep } from "../../testing-device";
import {
  type CanarySkills,
  canaryTokenOf,
  fails,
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
import { grantSessionActions } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  createTeamProject,
  linkRepo,
  pairDevice,
  setAudience,
  settled,
  shareDevice,
} from "../../testing-workzone";

/**
 * Phase 07.27-31 (SKL-05; D-21, D-23, D-37, D-47): a running Work Zone session whose audience changes gets its skills
 * bundle re-computed and sent in a `session.configure { settings: {}, reason: "access_changed", skills }`; the device
 * applies it between turns and answers `session.skills.applied`. Until the session's own device acks the session's
 * current bundle, no queued prompt is dispatched and a new prompt is refused `409 skills_pending`. A failed load drops
 * every skill. Real PostgreSQL, Redis and Garage.
 *
 * Cast (testing-skills personas): organization A: Sam (admin), Ana and Mia (developers, members of Sales; Mia also of
 * Finance), Lia (lead of Sales); organization B: Leo. Skills: the three canaries (Ana's `canary-personal`, `canary-team`
 * required for Sales, `canary-company` required for the company), Mia's own `mia-personal` and `finance-rule` (a company
 * skill required for Finance). Devices: Ana's Mac D (skills) with `notes` and `atlas-api` (linked to Atlas, Ana and
 * Mia), Ana's second Mac E (skills), Ana's server SRV (skills, a `service` host) with `srv-notes`, Leo's Mac (skills).
 */

type Cmd = Frame & { id: string; kind: string; payload: Json; sessionId: string };
type SkillsField = { bundleId: string; sha256: string; names: string[] };

let s: SkillsStack;
let canaries: CanarySkills;

let anaToken: string;
let dId: string;
let d: FakeDevice;
let e: FakeDevice;
let srvId: string;
let srv: FakeDevice;
let leo: FakeDevice;

let notesId: string;
let atlasRepoId: string;
let srvNotesId: string;
let leoNotesId: string;

/** Ana's session on `notes`, the one most cases follow from one audience change to the next. */
let S: string;
/** S's bundles: B1 = Ana alone, B2 = Ana and Mia. */
let B1: SkillsField;
let B2: SkillsField;

const SOLO = ["canary-company", "canary-personal", "canary-team"];
const SHARED = ["canary-company", "canary-team"];

/** The hello `FakeDevice.connect` sends, plus `skills: 1` (and the host / live sessions when given). */
async function connectWithSkills(
  deviceToken: string,
  opts: { host?: "service"; sessions?: string[] } = {},
): Promise<FakeDevice> {
  const dev = await FakeDevice.openPaired(s.stack.baseUrl, deviceToken);
  dev.send({
    type: "hello",
    protocolVersion: 1,
    device: {
      name: "Test Mac",
      platform: "darwin",
      daemonVersion: "0.0.0-test",
      ...(opts.host ? { host: opts.host } : {}),
    },
    runtimes: [
      { id: "claude-code", installed: true, version: "2.1.287", loggedIn: true },
      { id: "codex", installed: true, version: "0.160.0", loggedIn: false },
    ],
    ...(opts.sessions ? { sessions: opts.sessions } : {}),
    skills: 1,
  });
  await dev.next((f) => f.type === "welcome");
  return dev;
}

/** Announce the device's projects and its Claude catalog; the project ids by local id (superuser read). */
async function announce(
  dev: FakeDevice,
  deviceId: string,
  localIds: string[],
): Promise<Record<string, string>> {
  dev.send({
    type: "projects.sync",
    projects: localIds.map((localId) => ({ localId, name: localId, gitRemote: null, defaultBranch: "main" })),
  });
  await dev.next((f) => f.type === "projects.ack");
  dev.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await s.su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return ((r.rows[0]?.runtime_catalog as unknown[] | null) ?? []).length === 1;
  });
  const rows = (await s.su.query("select id, local_id from app.projects where device_id = $1", [deviceId]))
    .rows as Array<{ id: string; local_id: string }>;
  return Object.fromEntries(rows.map((r) => [r.local_id, r.id]));
}

/** The daemon's `session.skills.applied` (D-58): ids and a flag only. */
function applied(dev: FakeDevice, sessionId: string, bundleId: string | null, okFlag = true): void {
  dev.send({ type: "session.skills.applied", sessionId, bundleId, ok: okFlag });
}

/**
 * `as` starts a session on `projectId`; the device loads the start's bundle, acks it as the daemon does (the skills
 * ack, then the command's), and brings the session to `idle`.
 */
async function startOn(
  as: SkillsStack["ana"],
  dev: FakeDevice,
  projectId: string,
  body: Json = {},
): Promise<{ sessionId: string; skills: SkillsField | undefined }> {
  const res = await ok(as.request("POST", "/api/v1/work-sessions", { projectId, ...body }));
  const sessionId = res.id as string;
  const frame = (await dev.command("session.start", sessionId)) as Cmd;
  const skills = frame.payload.skills as SkillsField | undefined;
  if (skills) applied(dev, sessionId, skills.bundleId);
  dev.ack(frame.id);
  dev.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${sessionId}`,
    model: "claude-opus-5-5",
    permissionMode: "default",
  });
  dev.event(sessionId, { type: "session.state", status: "idle" });
  await eventually(async () => {
    const r = await row(sessionId);
    return r.status === "idle" && r.skill_bundle_applied_id === (skills?.bundleId ?? null);
  });
  return { sessionId, skills };
}

async function row(sessionId: string) {
  return (
    await s.su.query(
      "select status, created_by, skill_bundle_id, skill_bundle_applied_id from app.work_sessions where id = $1",
      [sessionId],
    )
  ).rows[0] as {
    status: string;
    created_by: string;
    skill_bundle_id: string | null;
    skill_bundle_applied_id: string | null;
  };
}

/** Every `session.configure` of the session that carried a `skills` key, oldest first (the durable command queue). */
async function skillConfigures(sessionId: string): Promise<Json[]> {
  return (
    await s.su.query(
      `select payload from app.device_commands
        where work_session_id = $1 and kind = 'session.configure' and payload ? 'skills' order by created_at`,
      [sessionId],
    )
  ).rows.map((r) => r.payload as Json);
}

/** The next skills configure the device receives for the session: checked for shape, then its command acked. */
async function nextSkillsConfigure(dev: FakeDevice, sessionId: string): Promise<SkillsField | null> {
  const cmd = (await dev.next(
    (f) =>
      f.type === "command" &&
      f.kind === "session.configure" &&
      f.sessionId === sessionId &&
      Object.hasOwn((f.payload ?? {}) as object, "skills"),
  )) as Cmd;
  dev.ack(cmd.id);
  expect(Object.keys(cmd.payload).sort()).toEqual(["reason", "settings", "skills"]);
  expect(cmd.payload.reason).toBe("access_changed");
  expect(cmd.payload.settings).toEqual({});
  const skills = cmd.payload.skills as SkillsField | null;
  if (skills) {
    // Ids, a hash and names only: never a path, a key or a body.
    expect(Object.keys(skills).sort()).toEqual(["bundleId", "names", "sha256"]);
    expect(skills.sha256).toMatch(/^[0-9a-f]{64}$/u);
    for (const name of skills.names) expect(name).toMatch(/^[a-z0-9][a-z0-9-]*$/u);
  }
  return skills;
}

const prompt = (as: SkillsStack["ana"], sessionId: string, body: string) =>
  as.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body });

async function promptStatus(id: string): Promise<string> {
  return (await s.su.query("select status from app.work_prompts where id = $1", [id])).rows[0]
    .status as string;
}

async function promptCount(sessionId: string): Promise<number> {
  return (
    await s.su.query("select count(*)::int as n from app.work_prompts where work_session_id = $1", [
      sessionId,
    ])
  ).rows[0].n as number;
}

/** The `prompt` command of `promptId` (the device takes it), then the turn runs and ends as the daemon reports it. */
async function runTurn(dev: FakeDevice, sessionId: string, promptId: string, end = true): Promise<void> {
  const cmd = (await dev.next(
    (f) =>
      f.type === "command" &&
      f.kind === "prompt" &&
      f.sessionId === sessionId &&
      (f.payload as Json).promptId === promptId,
  )) as Cmd;
  dev.ack(cmd.id);
  dev.event(sessionId, { type: "prompt.started", promptId });
  await eventually(async () => (await promptStatus(promptId)) === "running");
  if (end) await endTurn(dev, sessionId, promptId);
}

async function endTurn(dev: FakeDevice, sessionId: string, promptId: string): Promise<void> {
  dev.event(sessionId, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  await eventually(async () => (await promptStatus(promptId)) === "completed");
}

/** No `prompt` command for the session reached the device (after the link had time to deliver one). */
async function noPromptFrame(dev: FakeDevice, sessionId: string): Promise<void> {
  await sleep(300);
  expect(dev.pending("prompt").filter((f) => f.sessionId === sessionId)).toEqual([]);
}

async function refusedPending(as: SkillsStack["ana"], sessionId: string): Promise<void> {
  const before = await promptCount(sessionId);
  const audits = await auditCount(sessionId);
  const body = await fails(prompt(as, sessionId, "Not yet"), 409, SKILLS_PENDING_CODE);
  expect(body.error.message).toBe(SKILLS_PENDING_TEXT);
  expect(await promptCount(sessionId)).toBe(before);
  expect(await auditCount(sessionId)).toBe(audits);
}

async function auditCount(sessionId: string): Promise<number> {
  return (
    await s.su.query("select count(*)::int as n from app.audit_events where session_id = $1", [sessionId])
  ).rows[0].n as number;
}

async function archive(as: SkillsStack["ana"], sessionId: string): Promise<void> {
  await ok(as.request("POST", `/api/v1/work-sessions/${sessionId}/archive`));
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

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  await grantSessionActions(s.sam, s.anaId, [G.QUEUE]);
  await s.su.query(
    "update app.org_members set role = 'developer' where organization_id = $1 and user_id = any($2)",
    [s.orgA, [s.anaId, s.miaId]],
  );
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.miaId,
    scope: "personal",
    name: "mia-personal",
    install: { subject: "user", subjectId: s.miaId, mandatory: false },
  });
  await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "org",
    name: "finance-rule",
    install: { subject: "unit", subjectId: s.finance, mandatory: true },
  });
  await seedMembership(s.su, { org: s.orgA, unitId: s.finance, userId: s.miaId });

  const anaPaired = await pairDevice(s.stack, s.ana, "Ana's Mac");
  anaToken = anaPaired.token;
  dId = anaPaired.deviceId;
  d = await connectWithSkills(anaToken);
  const projects = await announce(d, dId, ["notes", "atlas-api"]);
  notesId = projects.notes!;
  atlasRepoId = projects["atlas-api"]!;
  const atlas = await createTeamProject(s.stack, s.sam, {
    name: "Atlas",
    members: [{ userId: s.anaId }, { userId: s.miaId }],
  });
  await linkRepo(s.stack, {
    organizationId: s.orgA,
    unitId: atlas.unitId,
    projectId: atlasRepoId,
    deviceId: dId,
    linkedBy: s.samId,
  });

  const second = await pairDevice(s.stack, s.ana, "Ana's other Mac");
  e = await connectWithSkills(second.token);

  const server = await pairDevice(s.stack, s.ana, "Ana's server");
  srvId = server.deviceId;
  srv = await connectWithSkills(server.token, { host: "service" });
  srvNotesId = (await announce(srv, srvId, ["srv-notes"]))["srv-notes"]!;

  // Organization B: the same canary names, Leo's own unit and device.
  const salesB = await seedUnit(s.su, { org: s.orgB, name: "Sales", createdBy: s.leoId });
  await seedMembership(s.su, { org: s.orgB, unitId: salesB, userId: s.leoId });
  await seedCanarySkills(s.su, { org: s.orgB, ana: s.leoId, sales: salesB });
  const leoPaired = await pairDevice(s.stack, s.leo, "Leo's Mac");
  leo = await connectWithSkills(leoPaired.token);
  leoNotesId = (await announce(leo, leoPaired.deviceId, ["leo-notes"]))["leo-notes"]!;
}, 300_000);

afterAll(async () => {
  for (const dev of [d, e, srv, leo]) await dev?.close().catch(() => {});
  await s?.stop();
});

describe("a session whose audience changes gets a new skills bundle (D-21, D-23, D-47)", () => {
  it("sharing Ana's session with Mia sends a configure frame whose bundle drops canary-personal; a queued prompt waits and a new one is refused skills_pending until the device acks; another bundle, device or organization's ack is ignored", async () => {
    const started = await startOn(s.ana, d, notesId);
    S = started.sessionId;
    B1 = started.skills!;
    expect(B1.names).toEqual(SOLO);

    // A turn runs and a second prompt waits behind it when the audience grows.
    const first = (await ok(prompt(s.ana, S, "First"))).id as string;
    await runTurn(d, S, first, false);
    const waiting = (await ok(prompt(s.ana, S, "Second"))).id as string;
    expect(await promptStatus(waiting)).toBe("queued");

    await shareDevice(s.ana, dId, s.miaId);
    await settled(s.stack, s.orgA);
    const next = await nextSkillsConfigure(d, S);
    expect(next?.names).toEqual(SHARED);
    expect(next?.bundleId).not.toBe(B1.bundleId);
    B2 = next!;
    expect((await row(S)).skill_bundle_id).toBe(B2.bundleId);
    expect((await row(S)).skill_bundle_applied_id).toBe(B1.bundleId);
    // Never a cut turn: the running turn goes on, no interrupt and no stop.
    expect(d.pending("interrupt").filter((f) => f.sessionId === S)).toEqual([]);
    expect(await promptStatus(first)).toBe("running");

    // The turn ends: the queued prompt stays queued (neither dispatched nor refused) while the bundle is not applied.
    await endTurn(d, S, first);
    await noPromptFrame(d, S);
    expect(await promptStatus(waiting)).toBe("queued");
    await refusedPending(s.ana, S);
    await refusedPending(s.mia, S);

    // A stale bundle id, Ana's other device, Leo's device and a malformed frame change nothing.
    applied(d, S, B1.bundleId);
    applied(e, S, B2.bundleId);
    applied(leo, S, B2.bundleId);
    d.send({ type: "session.skills.applied", sessionId: "not-a-session", bundleId: B2.bundleId, ok: true });
    await d.next((f) => f.type === "error" && f.code === "invalid_frame");
    await sleep(300);
    expect((await row(S)).skill_bundle_applied_id).toBe(B1.bundleId);
    await noPromptFrame(d, S);
    await refusedPending(s.ana, S);

    // The session's own device acks the session's bundle: the queue moves, and a new prompt is taken.
    applied(d, S, B2.bundleId);
    await runTurn(d, S, waiting);
    expect((await row(S)).skill_bundle_applied_id).toBe(B2.bundleId);
    const third = (await ok(prompt(s.ana, S, "Third"))).id as string;
    await runTurn(d, S, third);
  });

  it("un-sharing brings the personal skills back at the next ack (the same bundle row as before)", async () => {
    await ok(s.ana.request("DELETE", `/api/v1/devices/${dId}/grants/user/${s.miaId}`));
    await settled(s.stack, s.orgA);
    const back = await nextSkillsConfigure(d, S);
    expect(back?.names).toEqual(SOLO);
    expect(back?.bundleId).toBe(B1.bundleId);
    await refusedPending(s.ana, S);
    applied(d, S, B1.bundleId);
    await eventually(async () => (await row(S)).skill_bundle_applied_id === B1.bundleId);
    const p = (await ok(prompt(s.ana, S, "Alone again"))).id as string;
    await runTurn(d, S, p);
  });

  it("the device shared with everyone sends the narrower bundle too; a failed load drops every skill, the next dispatch does not rebuild, and the end of the share brings the skills back", async () => {
    await ok(s.ana.request("PATCH", `/api/v1/devices/${dId}`, { shared: true }));
    await settled(s.stack, s.orgA);
    const everyone = await nextSkillsConfigure(d, S);
    expect(everyone?.bundleId).toBe(B2.bundleId);
    await refusedPending(s.ana, S);

    applied(d, S, B2.bundleId, false);
    expect(await nextSkillsConfigure(d, S)).toBeNull();
    expect((await row(S)).skill_bundle_id).toBeNull();
    await refusedPending(s.ana, S);

    applied(d, S, null);
    await eventually(async () => (await row(S)).skill_bundle_applied_id === null);
    const count = (await skillConfigures(S)).length;
    const p = (await ok(prompt(s.ana, S, "Without skills"))).id as string;
    await runTurn(d, S, p);
    expect((await skillConfigures(S)).length).toBe(count);

    await ok(s.ana.request("PATCH", `/api/v1/devices/${dId}`, { shared: false }));
    await settled(s.stack, s.orgA);
    expect((await nextSkillsConfigure(d, S))?.bundleId).toBe(B1.bundleId);
    applied(d, S, B1.bundleId);
    await eventually(async () => (await row(S)).skill_bundle_applied_id === B1.bundleId);
  });

  it("a reconnect re-sends a pending configure, and its ack clears the gate", async () => {
    await shareDevice(s.ana, dId, s.miaId);
    await settled(s.stack, s.orgA);
    expect((await nextSkillsConfigure(d, S))?.bundleId).toBe(B2.bundleId);
    // The command was acked, but the skills acknowledgement is lost: the link drops before the device sends it.
    await eventually(async () => {
      const open = await s.su.query(
        "select count(*)::int as n from app.device_commands where work_session_id = $1 and kind = 'session.configure' and status in ('pending', 'sent')",
        [S],
      );
      return open.rows[0].n === 0;
    });
    await d.close();
    const live = (
      await s.su.query(
        "select id from app.work_sessions where device_id = $1 and status in ('provisioning','idle','running','waiting_approval','host_offline')",
        [dId],
      )
    ).rows.map((r) => r.id as string);
    d = await connectWithSkills(anaToken, { sessions: live });
    expect((await nextSkillsConfigure(d, S))?.bundleId).toBe(B2.bundleId);
    // The Device Link delivers at least once: a copy of the same configure may follow (the daemon applies it again).
    await sleep(300);
    for (const f of d.pending("session.configure").filter((x) => x.sessionId === S)) {
      expect(((f.payload as Json).skills as SkillsField).bundleId).toBe(B2.bundleId);
      d.frames.splice(d.frames.indexOf(f), 1);
      d.ack(f.id as string);
    }
    await refusedPending(s.ana, S);
    applied(d, S, B2.bundleId);
    await eventually(async () => (await row(S)).skill_bundle_applied_id === B2.bundleId);
    const p = (await ok(prompt(s.ana, S, "After the reconnect"))).id as string;
    await runTurn(d, S, p);

    await ok(s.ana.request("DELETE", `/api/v1/devices/${dId}/grants/user/${s.miaId}`));
    await settled(s.stack, s.orgA);
    expect((await nextSkillsConfigure(d, S))?.bundleId).toBe(B1.bundleId);
    applied(d, S, B1.bundleId);
    await eventually(async () => (await row(S)).skill_bundle_applied_id === B1.bundleId);
  });

  it("a policy sweep and a new version of a kept skill send no skills configure", async () => {
    const before = (await skillConfigures(S)).length;
    await ok(s.sam.request("PUT", "/api/v1/work-zone-policy", { allowFastMode: true }));
    await settled(s.stack, s.orgA);
    expect((await skillConfigures(S)).length).toBe(before);

    await newStableVersion(
      s.orgA,
      canaries.company.skillId,
      "canary-company",
      "# canary-company\n\nVersion two.\n",
    );
    await ok(s.sam.request("PUT", "/api/v1/work-zone-policy", { allowFastMode: false }));
    await settled(s.stack, s.orgA);
    expect((await skillConfigures(S)).length).toBe(before);
    const p = (await ok(prompt(s.ana, S, "Same skills"))).id as string;
    await runTurn(d, S, p);
    expect((await skillConfigures(S)).length).toBe(before);
    expect((await row(S)).skill_bundle_id).toBe(B1.bundleId);
    await archive(s.ana, S);
  });

  it("an audience change that sends no signal (a session made visible to its project) is caught before the next turn: the configure first, the prompt only after the ack", async () => {
    const { sessionId: U, skills } = await startOn(s.ana, d, atlasRepoId, { visibility: { kind: "owner" } });
    expect(skills?.names).toEqual(SOLO);
    const before = (await skillConfigures(U)).length;
    await setAudience(s.ana, U, { kind: "project" });
    await settled(s.stack, s.orgA);
    expect((await skillConfigures(U)).length).toBe(before);

    const p = (await ok(prompt(s.ana, U, "Now with Mia"))).id as string;
    const next = await nextSkillsConfigure(d, U);
    expect(next?.names).toEqual(SHARED);
    await noPromptFrame(d, U);
    expect(await promptStatus(p)).toBe("queued");
    applied(d, U, next!.bundleId);
    await runTurn(d, U, p);
    await archive(s.ana, U);
  });

  it("Assign to me on a server: the new creator's bundle carries neither Ana's nor Mia's personal skill (Ana stays as device owner)", async () => {
    const { sessionId: T, skills } = await startOn(s.ana, srv, srvNotesId);
    expect(skills?.names).toEqual(SOLO);
    await shareDevice(s.ana, srvId, s.miaId);
    await settled(s.stack, s.orgA);
    const shared = await nextSkillsConfigure(srv, T);
    expect(shared?.names).toEqual(SHARED);
    applied(srv, T, shared!.bundleId);
    await eventually(async () => (await row(T)).skill_bundle_applied_id === shared!.bundleId);

    await ok(s.mia.request("POST", `/api/v1/work-sessions/${T}/assign`));
    expect((await row(T)).created_by).toBe(s.miaId);
    // Mia's own rules apply now (finance-rule, required for Finance), never a personal skill of either of them.
    // The original device owner started locally. Assignment makes this a remote session.
    // A device share cannot authorize a new bundle, nor may the refused text enter the queue.
    await fails(prompt(s.mia, T, "Before host consent"), 409, "host_admission_required");
    expect(await promptCount(T)).toBe(0);
    const review = await ok(s.ana.request("GET", "/api/v1/work-admissions"));
    const request = review.requests.find((r: Json) => r.projectId === srvNotesId);
    expect(request).toMatchObject({ requesterId: s.miaId, deviceId: srvId, revision: 1 });
    await eventually(async () => {
      const result = await s.su.query(
        `select status from app.device_commands
           where work_session_id = $1 and kind = 'session.configure'
             and payload->'skills'->>'bundleId' = $2`,
        [T, (await row(T)).skill_bundle_id],
      );
      return result.rows.length === 1 && result.rows[0].status === "failed";
    });
    expect(srv.pending("session.configure")).toHaveLength(0);
    await ok(
      s.ana.request("POST", `/api/v1/work-admissions/${request.requestId}/decision`, {
        decision: "accept",
        expectedRevision: request.revision,
      }),
    );
    expect(await promptCount(T)).toBe(0);
    const assigned = await nextSkillsConfigure(srv, T);
    expect(assigned?.names).toEqual(["canary-company", "canary-team", "finance-rule"]);
    expect((await row(T)).skill_bundle_id).toBe(assigned!.bundleId);
    await refusedPending(s.mia, T);
    applied(srv, T, assigned!.bundleId);
    await eventually(async () => (await row(T)).skill_bundle_applied_id === assigned!.bundleId);
    const p = (await ok(prompt(s.mia, T, "Mine now"))).id as string;
    await runTurn(srv, T, p);
    await archive(s.mia, T);
  });

  it("nothing crosses tenants: Leo's organization gets its own bundles, and no frame to Ana's devices names another organization's bundle", async () => {
    const { skills } = await startOn(s.leo, leo, leoNotesId);
    expect(skills?.names).toEqual(SOLO);
    const leoRow = await s.su.query("select organization_id from app.skill_bundles where id = $1", [
      skills!.bundleId,
    ]);
    expect(leoRow.rows[0].organization_id).toBe(s.orgB);

    const named = (
      await s.su.query(
        `select distinct coalesce(payload->'skills'->>'bundleId', '') as bundle_id from app.device_commands
          where device_id = any($1) and payload->'skills' is not null and jsonb_typeof(payload->'skills') = 'object'`,
        [[dId, srvId]],
      )
    ).rows.map((r) => r.bundle_id as string);
    expect(named.length).toBeGreaterThan(2);
    const orgs = await s.su.query(
      "select distinct organization_id from app.skill_bundles where id = any($1::uuid[])",
      [named],
    );
    expect(orgs.rows.map((r) => r.organization_id)).toEqual([s.orgA]);

    // No log line carries a skill's content.
    for (const name of ["canary-personal", "canary-team", "canary-company"]) {
      expect(s.logs.some((l) => l.includes(canaryTokenOf(name)))).toBe(false);
    }
  });
});
