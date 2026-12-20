import { randomUUID } from "node:crypto";
import { SessionSkillsView } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventually, FakeDevice, type Frame } from "../../testing-device";
import {
  type CanarySkills,
  type Json,
  ok,
  type SkillsStack,
  seedCanarySkills,
  startSkillsStack,
} from "../../testing-skills";
import { CLAUDE_CATALOG, pairDevice, settled, shareDevice } from "../../testing-workzone";

/**
 * Phase 07.27-31 (SKL-05; D-23, D-24, D-37; UI-SPEC § 12, R18, U-24): `GET /work-sessions/:id/skills`, the skills a
 * Work Zone session loaded as each viewer may see them: by name only the ones the viewer may read, the rest as a count,
 * whether the session is shared and whether the viewer owns its device; `runtime_too_old` for a device without
 * `hello.skills`, `none` without a bundle, `pending` while the device has not acked a new one. Hidden as the session's
 * 404 for anyone who may not read the session. Real PostgreSQL, Redis and Garage.
 *
 * Cast (testing-skills personas): organization A: Sam (admin), Ana and Mia (developers, members of Sales); organization
 * B: Leo, with no skills at all. Devices: Ana's Mac (skills) with `notes`, Ana's old Mac (no `hello.skills`) with
 * `old-notes`, Leo's Mac (skills) with `leo-notes`.
 */

type Cmd = Frame & { id: string; payload: Json; sessionId: string };
type SkillsField = { bundleId: string; sha256: string; names: string[] };

let s: SkillsStack;
let canaries: CanarySkills;
let dId: string;
let d: FakeDevice;
let old: FakeDevice;
let leo: FakeDevice;
let notesId: string;
let oldNotesId: string;
let leoNotesId: string;

let S: string;
let B1: SkillsField;

async function connectWithSkills(deviceToken: string): Promise<FakeDevice> {
  const dev = await FakeDevice.openPaired(s.stack.baseUrl, deviceToken);
  dev.send({
    type: "hello",
    protocolVersion: 1,
    device: { name: "Test Mac", platform: "darwin", daemonVersion: "0.0.0-test" },
    runtimes: [
      { id: "claude-code", installed: true, version: "2.1.287", loggedIn: true },
      { id: "codex", installed: true, version: "0.160.0", loggedIn: false },
    ],
    skills: 1,
  });
  await dev.next((f) => f.type === "welcome");
  return dev;
}

async function announce(dev: FakeDevice, deviceId: string, localId: string): Promise<string> {
  dev.send({
    type: "projects.sync",
    projects: [{ localId, name: localId, gitRemote: null, defaultBranch: "main" }],
  });
  await dev.next((f) => f.type === "projects.ack");
  dev.capabilities([CLAUDE_CATALOG], false);
  await eventually(async () => {
    const r = await s.su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return ((r.rows[0]?.runtime_catalog as unknown[] | null) ?? []).length === 1;
  });
  return (
    await s.su.query("select id from app.projects where device_id = $1 and local_id = $2", [
      deviceId,
      localId,
    ])
  ).rows[0].id as string;
}

/** `as` starts a session; the device acks the start's bundle (when any) and brings the session to `idle`. */
async function startOn(
  as: SkillsStack["ana"],
  dev: FakeDevice,
  projectId: string,
): Promise<{ sessionId: string; skills: SkillsField | undefined }> {
  const sessionId = (await ok(as.request("POST", "/api/v1/work-sessions", { projectId }))).id as string;
  const frame = (await dev.command("session.start", sessionId)) as Cmd;
  const skills = frame.payload.skills as SkillsField | undefined;
  if (skills) dev.send({ type: "session.skills.applied", sessionId, bundleId: skills.bundleId, ok: true });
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
    const r = (
      await s.su.query("select status, skill_bundle_applied_id from app.work_sessions where id = $1", [
        sessionId,
      ])
    ).rows[0] as { status: string; skill_bundle_applied_id: string | null };
    return r.status === "idle" && r.skill_bundle_applied_id === (skills?.bundleId ?? null);
  });
  return { sessionId, skills };
}

/** The view as `as` reads it: 200, `no-store`, parsed by the contract. */
async function view(as: SkillsStack["ana"], sessionId: string): Promise<SessionSkillsView> {
  const res = await fetch(`${s.stack.baseUrl}/api/v1/work-sessions/${sessionId}/skills`, {
    headers: { authorization: `Bearer ${await as.token()}` },
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  assertNothingInternal(text);
  return SessionSkillsView.parse(JSON.parse(text));
}

/** No path, object key, bundle id or hash, token or body ever leaves in the view. */
function assertNothingInternal(text: string): void {
  expect(text).not.toMatch(/ocw\/skills|skill-bundles|org\/[0-9a-f-]{36}|SKILL\.md|CANARY-/u);
  if (B1) {
    expect(text).not.toContain(B1.bundleId);
    expect(text).not.toContain(B1.sha256);
  }
}

const byTitle = (v: SessionSkillsView) => v.skills.map((k) => k.title).sort();

beforeAll(async () => {
  s = await startSkillsStack({ storage: true });
  await s.su.query(
    "update app.org_members set role = 'developer' where organization_id = $1 and user_id = any($2)",
    [s.orgA, [s.anaId, s.miaId]],
  );
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });

  const paired = await pairDevice(s.stack, s.ana, "Ana's Mac");
  dId = paired.deviceId;
  d = await connectWithSkills(paired.token);
  notesId = await announce(d, dId, "notes");

  const oldPaired = await pairDevice(s.stack, s.ana, "Ana's old Mac");
  old = await FakeDevice.connect(s.stack.baseUrl, oldPaired.token);
  oldNotesId = await announce(old, oldPaired.deviceId, "old-notes");

  const leoPaired = await pairDevice(s.stack, s.leo, "Leo's Mac");
  leo = await connectWithSkills(leoPaired.token);
  leoNotesId = await announce(leo, leoPaired.deviceId, "leo-notes");

  const started = await startOn(s.ana, d, notesId);
  S = started.sessionId;
  B1 = started.skills!;
}, 300_000);

afterAll(async () => {
  for (const dev of [d, old, leo]) await dev?.close().catch(() => {});
  await s?.stop();
});

describe("GET /work-sessions/:id/skills (R18, U-24)", () => {
  it("answers loaded / none / runtime_too_old, only skills the viewer may read by name, hidden as a count, shared and deviceOwner flags", async () => {
    const mine = await view(s.ana, S);
    expect(mine.state).toBe("loaded");
    expect(mine.hidden).toBe(0);
    expect(mine.shared).toBe(false);
    expect(mine.deviceOwner).toBe(true);
    expect(mine.skills).toEqual([
      {
        id: canaries.company.skillId,
        feedbackVersionId: canaries.company.versionId,
        title: "canary-company",
        scope: "org",
        version: "1.0.0",
        required: true,
      },
      {
        id: canaries.personal.skillId,
        feedbackVersionId: canaries.personal.versionId,
        title: "canary-personal",
        scope: "personal",
        version: "1.0.0",
        required: false,
      },
      {
        id: canaries.team.skillId,
        feedbackVersionId: canaries.team.versionId,
        title: "canary-team",
        scope: "unit",
        version: "1.0.0",
        required: true,
      },
    ]);

    const older = await startOn(s.ana, old, oldNotesId);
    expect(older.skills).toBeUndefined();
    expect(await view(s.ana, older.sessionId)).toEqual({
      state: "runtime_too_old",
      skills: [],
      hidden: 0,
      shared: false,
      deviceOwner: true,
    });

    // Organization B has no skill at all: a skills device with nothing to load.
    const empty = await startOn(s.leo, leo, leoNotesId);
    expect(empty.skills).toBeUndefined();
    expect(await view(s.leo, empty.sessionId)).toEqual({
      state: "none",
      skills: [],
      hidden: 0,
      shared: false,
      deviceOwner: true,
    });
  });

  it("Sam (admin) reads Ana's solo session through the admin rule and sees her personal skill only as hidden", async () => {
    const audits = (
      await s.su.query("select count(*)::int as n from app.audit_events where session_id = $1", [S])
    ).rows[0].n as number;
    const sam = await view(s.sam, S);
    expect(sam.state).toBe("loaded");
    expect(byTitle(sam)).toEqual(["canary-company", "canary-team"]);
    expect(sam.hidden).toBe(1);
    expect(sam.shared).toBe(false);
    expect(sam.deviceOwner).toBe(false);
    expect(JSON.stringify(sam)).not.toContain("canary-personal");
    // The session open writes the admin's audit row; this per-viewer read does not.
    expect(
      (await s.su.query("select count(*)::int as n from app.audit_events where session_id = $1", [S])).rows[0]
        .n,
    ).toBe(audits);
  });

  it("Leo is refused: another organization and Mia outside the audience get the session's 404", async () => {
    const missing = await s.mia.request("GET", `/api/v1/work-sessions/${randomUUID()}/skills`);
    expect(missing.status).toBe(404);
    for (const who of [s.leo, s.mia]) {
      const res = await who.request("GET", `/api/v1/work-sessions/${S}/skills`);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
  });

  it("Mia, once the device is shared with her: the loaded bundle names what she may read and counts the rest until the device acks the new one", async () => {
    await shareDevice(s.ana, dId, s.miaId);
    await settled(s.stack, s.orgA);
    const cmd = (await d.next(
      (f) =>
        f.type === "command" &&
        f.kind === "session.configure" &&
        f.sessionId === S &&
        Object.hasOwn((f.payload ?? {}) as object, "skills"),
    )) as Cmd;
    d.ack(cmd.id);
    const B2 = cmd.payload.skills as SkillsField;

    const before = await view(s.mia, S);
    expect(before.state).toBe("pending");
    expect(byTitle(before)).toEqual(["canary-company", "canary-team"]);
    expect(before.hidden).toBe(1);
    expect(before.shared).toBe(true);
    expect(before.deviceOwner).toBe(false);
    // Ana still sees her own skill by name while it is loaded.
    expect(byTitle(await view(s.ana, S))).toEqual(["canary-company", "canary-personal", "canary-team"]);

    d.send({ type: "session.skills.applied", sessionId: S, bundleId: B2.bundleId, ok: true });
    await eventually(
      async () =>
        (await s.su.query("select skill_bundle_applied_id from app.work_sessions where id = $1", [S])).rows[0]
          .skill_bundle_applied_id === B2.bundleId,
    );
    const after = await view(s.mia, S);
    expect(after.state).toBe("loaded");
    expect(after.hidden).toBe(0);
    expect(after.shared).toBe(true);
    expect(JSON.stringify(after)).not.toContain("canary-personal");
    const ana = await view(s.ana, S);
    expect(ana).toMatchObject({ state: "loaded", hidden: 0, shared: true, deviceOwner: true });
    expect(byTitle(ana)).toEqual(["canary-company", "canary-team"]);
  });
});
