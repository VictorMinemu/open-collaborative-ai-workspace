import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  SessionArtifactList,
  SessionArtifactShare,
  WorkSessionDetail,
  WorkSessionVisibilityView,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TestClient } from "../../testing";
import { completionFixture } from "../../testing-artifacts";
import { listSessionArtifacts } from "./artifact-access";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
  const { f } = fixture;
  const setup = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await setup.connect();
  try {
    // Same name and independent file rules never substitute for an audience binding.
    await setup.query("update app.org_members set display_name='Teammate' where user_id=$1", [
      f.group.denied.userId,
    ]);
  } finally {
    await setup.end();
  }
  await f.grant(f.group.denied.userId, [G.FILES_VIEW, G.FILES_DOWNLOAD]);
}, 180000);
afterAll(async () => {
  await fixture?.f.close();
});

const base = () => `/api/v1/work-sessions/${fixture.f.sessionId}/artifacts`;
const shares = (id: string) => `${base()}/${id}/shares`;
async function list(client: TestClient) {
  const result = await client.request("GET", base());
  expect(result.status).toBe(200);
  return SessionArtifactList.parse(result.body);
}

it("checks the visible roster and fresh viewer rights before offering a publication", async () => {
  const { f } = fixture;
  const path = `${base()}?sharing=true`;
  const result = await f.owner.client.request("GET", path);
  expect(result.status).toBe(200);
  const listed = SessionArtifactList.parse(result.body);
  expect(listed.sharing).toMatchObject({
    mode: "encrypted_only",
    retentionDays: 30,
    policyRevision: 2,
    checkoutGeneration: f.checkoutGeneration,
  });
  const ids = listed.sharing && "recipientIds" in listed.sharing ? listed.sharing.recipientIds : [];
  expect(ids).toEqual(expect.arrayContaining([f.collaborator.userId, f.preview.userId]));
  const session = `/api/v1/work-sessions/${f.sessionId}`;
  const roster = await f.owner.client.request("GET", `${session}/visibility`);
  expect(roster.status).toBe(200);
  for (const userId of ids)
    expect(WorkSessionVisibilityView.parse(roster.body).viewers.people).toContainEqual(
      expect.objectContaining({ userId }),
    );
  for (const skip of [f.owner, f.group.denied, f.group.outsider, f.group.inactive])
    expect(ids).not.toContain(skip.userId);
  expect((await list(f.owner.client)).sharing).toBeUndefined();
  expect((await f.owner.client.request("GET", `${path}&recipientId=${f.preview.userId}`)).status).toBe(400);
  expect((await f.group.denied.client.request("GET", path)).status).toBe(404);
  const reader = await f.preview.client.request("GET", path);
  expect(reader.status).toBe(200);
  expect(reader.body).toEqual({ items: [] });
  expect(JSON.stringify(result.body)).not.toMatch(/displayName|name|handle|projectId|path|deviceId|staging/i);
  const rights = async (client: TestClient) => {
    const reply = await client.request("GET", session);
    expect(reply.status).toBe(200);
    return WorkSessionDetail.parse(reply.body).viewerCan;
  };
  expect(await rights(f.owner.client)).toEqual(
    expect.arrayContaining([G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE]),
  );
  const view = await rights(f.preview.client);
  expect(view).toContain(G.FILES_VIEW);
  expect(view).not.toContain(G.FILES_SHARE);
  expect(view).not.toContain(G.FILES_REQUEST);
  const assigned = await rights(f.collaborator.client);
  expect(assigned).toContain(G.FILES_VIEW);
  expect(assigned).not.toContain(G.FILES_SHARE);
  expect(assigned).not.toContain(G.FILES_DOWNLOAD);
  const rule = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.preview.userId,
    permission: G.FILES_VIEW,
    effect: "deny",
  });
  expect(rule.status).toBe(200);
  try {
    expect(await rights(f.preview.client)).not.toContain(G.FILES_VIEW);
    const changed = SessionArtifactList.parse((await f.owner.client.request("GET", path)).body).sharing;
    if (!changed || !("recipientIds" in changed)) throw Error("Missing publisher decision");
    expect(changed.recipientIds).not.toContain(f.preview.userId);
    expect((await f.preview.client.request("GET", path)).status).toBe(404);
  } finally {
    await f.revoke(String(rule.body?.id));
  }
}, 30000);

it("offers only the publishing owner when everyone else loses file access, without creating a self grant", async () => {
  const { f } = fixture;
  const path = `${base()}?sharing=true`;
  const previous = SessionArtifactList.parse((await f.owner.client.request("GET", path)).body).sharing;
  if (!previous || !("recipientIds" in previous) || !previous.recipientIds.length)
    throw Error("Missing initial audience");
  const deny: string[] = [];
  try {
    for (const id of previous.recipientIds) {
      const response = await f.admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: id,
        permission: G.FILES_VIEW,
        effect: "deny",
      });
      expect(response.status).toBe(200);
      deny.push(String(response.body?.id));
    }
    const next = SessionArtifactList.parse((await f.owner.client.request("GET", path)).body);
    expect(next.sharing).toMatchObject({
      checkoutGeneration: f.checkoutGeneration,
      recipientIds: [f.owner.userId],
    });
    expect(next.items).toEqual([]);
  } finally {
    for (const id of deny) await f.revoke(id);
  }
}, 30000);

it("lists only eligible names for each reader and rotates one exact grant across replicas", async () => {
  const { f } = fixture;
  const one = await fixture.publish();
  const second = await fixture.publish(undefined, [f.collaborator.userId]);
  const direct = await f.deps.core.db.withTenant(f.actor(f.preview), (tx) =>
    listSessionArtifacts(tx, f.deps, f.sessionId),
  );
  expect(direct.items.map((x) => x.artifactId)).toEqual([one.artifactId]);
  expect(await list(f.preview.client)).toEqual({
    items: [
      expect.objectContaining({
        artifactId: one.artifactId,
        version: one.version,
        filename: "result.md",
        canDownload: false,
        canShare: false,
      }),
    ],
  });
  const publisher = await list(f.owner.client);
  expect(publisher).toMatchObject({
    items: [{ artifactId: second.artifactId }, { artifactId: one.artifactId }],
  });
  expect(await list(f.host.client)).toEqual({ items: [] });
  const view = await list(f.preview.client);
  expect(view.items[0]?.shares).toBeUndefined();
  expect(JSON.stringify(view)).not.toMatch(
    /docs\/|sha256|transferId|keyRef|stagingId|recipientId|shareId|candidate/i,
  );
  expect((await list(f.collaborator.client)).items).toMatchObject([
    { canDownload: true },
    { canDownload: true },
  ]);
  const item = publisher.items[1]!;
  expect(item).toMatchObject({ canShare: true, canDownload: false });
  const share = item.shares!.find((s) => s.recipientId === f.preview.userId)!;
  const original = item.shares!.find((s) => s.recipientId === f.collaborator.userId)!;
  const remove = { version: one.version, shareId: share.shareId, expectedGeneration: share.generation };
  const url = shares(one.artifactId);
  expect((await f.preview.client.request("DELETE", url, remove)).status).toBe(404);
  expect((await f.owner.client.request("DELETE", shares(second.artifactId), remove)).status).toBe(409);
  expect((await f.owner.client.request("DELETE", url, { ...remove, userId: f.owner.userId })).status).toBe(
    400,
  );
  const deleted = await f.remote!.request("DELETE", url, remove);
  expect(deleted.status).toBe(200);
  expect(deleted.body).toEqual({ ...share, state: "revoked" });
  expect(await list(f.preview.client)).toEqual({ items: [] });
  expect((await list(f.collaborator.client)).items).toHaveLength(2);
  expect((await f.owner.client.request("DELETE", url, remove)).status).toBe(409);
  const grant = { ...remove, recipientId: f.preview.userId };
  const race = await Promise.all([f.remote!, f.owner.client].map((c) => c.request("POST", url, grant)));
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const successor = SessionArtifactShare.parse(race.find((r) => r.status === 200)?.body);
  expect(successor).toMatchObject({
    generation: share.generation + 1,
    state: "active",
    recipientId: f.preview.userId,
  });
  expect(successor.shareId).not.toBe(share.shareId);
  expect((await f.owner.client.request("DELETE", url, remove)).status).toBe(409);
  expect((await list(f.preview.client)).items).toMatchObject([
    { artifactId: one.artifactId, canDownload: false },
  ]);
  const current = (await list(f.owner.client)).items.find((x) => x.artifactId === one.artifactId)!;
  expect(current.shares).toEqual(expect.arrayContaining([original, successor]));
  expect(current.shares).toHaveLength(2);
  const first = {
    version: second.version,
    recipientId: f.preview.userId,
    shareId: null,
    expectedGeneration: 0,
  };
  const granted = await f.owner.client.request("POST", shares(second.artifactId), first);
  expect(granted.status).toBe(200);
  expect(granted.body).toMatchObject({ recipientId: f.preview.userId, generation: 1, state: "active" });
  expect((await list(f.preview.client)).items).toHaveLength(2);
  for (const recipientId of [
    f.owner.userId,
    f.group.inactive.userId,
    f.group.outsider.userId,
    randomUUID(),
  ]) {
    const denied = await f.owner.client.request("POST", url, { ...first, recipientId });
    expect(denied.status).toBe(404);
  }
  const audit = await f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{ action: string; result: string; metadata: unknown }>(
          sql`select action,result,metadata from app.audit_events where session_id=${f.sessionId}
      and action in ('work_session.artifact_grant','work_session.artifact_revoke')`,
        )
      ).rows,
  );
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: "work_session.artifact_grant", result: "success" }),
      expect.objectContaining({ action: "work_session.artifact_revoke", result: "denied" }),
    ]),
  );
  expect(JSON.stringify(audit)).not.toMatch(/result\.md|candidate|sha256|path|transferId/);
  for (const person of [f.group.denied, f.group.outsider, f.group.inactive]) {
    const refused = await person.client.request("GET", base());
    expect([401, 403, 404]).toContain(refused.status);
    expect(JSON.stringify(refused.body)).not.toContain("result.md");
  }
  expect((await new TestClient(f.stack.baseUrl).request("GET", base())).status).toBe(401);
}, 30000);

it("keeps revocation exclusive to the publisher with independent sharing and management rights", async () => {
  const { f } = fixture;
  const item = await fixture.publish();
  const lookup = async () =>
    (await list(f.owner.client)).items.find((x) => x.artifactId === item.artifactId)!;
  const share = (await lookup()).shares![0]!;
  const request = { version: item.version, shareId: share.shareId, expectedGeneration: share.generation };
  for (const permission of [G.FULL_CONTROL, G.FILES_SHARE] as const) {
    const rule = await f.admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: f.owner.userId,
      permission,
      effect: "deny",
    });
    expect(rule.status).toBe(200);
    try {
      expect((await f.owner.client.request("DELETE", shares(item.artifactId), request)).status).toBe(404);
    } finally {
      await f.revoke(String(rule.body?.id));
    }
    expect((await lookup()).shares).toContainEqual(share);
  }
  const { core } = f.deps;
  const asWrongActor = await core.db.withTenant(
    f.actor(f.collaborator),
    async (tx) =>
      (
        await tx.execute(
          sql`select * from app.change_session_artifact_share(${f.sessionId},${item.artifactId},${item.version},
      ${share.recipientId},${share.shareId},${share.generation},'revoke')`,
        )
      ).rows,
  );
  expect(asWrongActor).toEqual([]);
  expect((await lookup()).shares).toContainEqual(share);
  const denied = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.preview.userId,
    permission: G.FILES_VIEW,
    effect: "deny",
  });
  expect(denied.status).toBe(200);
  try {
    expect((await f.preview.client.request("GET", base())).status).toBe(404);
    expect((await list(f.collaborator.client)).items.some((x) => x.artifactId === item.artifactId)).toBe(
      true,
    );
  } finally {
    await f.revoke(String(denied.body?.id));
  }
  const members = `/api/v1/units/${f.group.unitId}/members`;
  expect((await f.admin.request("DELETE", `${members}/${f.preview.userId}`)).status).toBe(200);
  try {
    expect((await f.preview.client.request("GET", base())).status).toBe(404);
    expect((await list(f.collaborator.client)).items.some((x) => x.artifactId === item.artifactId)).toBe(
      true,
    );
  } finally {
    expect(
      (await f.admin.request("POST", members, { userId: f.preview.userId, role: "member" })).status,
    ).toBe(200);
  }
}, 30000);

it("drops old host generations, disabled storage and the recipient list before returning a new offer", async () => {
  const { f } = fixture;
  const path = `${base()}?sharing=true`;
  const detail = async () => {
    const result = await f.owner.client.request("GET", path);
    expect(result.status).toBe(200);
    return SessionArtifactList.parse(result.body);
  };
  const next = randomUUID();
  await f.reconnect(next);
  expect((await detail()).sharing).toMatchObject({ checkoutGeneration: next });
  await f.offline();
  expect((await detail()).sharing).toMatchObject({ checkoutGeneration: null });
  const disabled = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
    artifactStorageMode: "disabled",
    expectedArtifactPolicyRevision: 2,
  });
  expect(disabled.status).toBe(200);
  expect(await detail()).toEqual({ items: [], sharing: { mode: "disabled" } });
  expect((await f.preview.client.request("GET", path)).body).toEqual({ items: [] });
}, 30000);
