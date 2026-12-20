import { randomUUID } from "node:crypto";
import { workSessions } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { mcpAccessFixture } from "../../testing-mcp-access";
import { setAudience, shareDevice } from "../../testing-workzone";

const setup = mcpAccessFixture();
it("rejects hidden or unavailable source versions and freezes the current readers before release", async () => {
  const { core, f, ref, source, sessionId, owner, add, bind } = await setup();
  const canRead = (userId: string, organizationId = f.orgA) =>
    core.db.withTenant(
      { userId, organizationId },
      async (tx) =>
        (await tx.select({ id: workSessions.id }).from(workSessions).where(eq(workSessions.id, sessionId)))
          .length === 1,
    );
  for (const invalid of [
    { sourceId: randomUUID() },
    { sourceVersion: "2" },
    { sourceKind: "file" as const },
  ]) {
    expect(await bind([{ ...source, ...invalid }])).toBe(false);
  }
  expect(await bind()).toBe(true);
  const audience = await f.su.query<{ user_id: string }>(
    "select user_id from app.workspace_mcp_audience where work_session_id=$1 order by user_id",
    [sessionId],
  );
  expect(audience.rows.map((r) => r.user_id)).toEqual([f.victorId, f.samId, owner.userId].sort());
  expect(await canRead(f.samId)).toBe(true);
  expect(await canRead(f.eveId, f.orgB)).toBe(false);
  await add(f.luisId);
  await shareDevice(owner.client, ref.deviceId, f.luisId);
  const expanded = await f.victor.request("PUT", `/api/v1/work-sessions/${sessionId}/visibility`, {
    kind: "people",
    userIds: [f.samId, f.luisId],
  });
  expect(expanded.status).toBe(422);
  // Even a deliberately stale grant from an older process is contained by RLS.
  await f.su.query(
    "insert into app.work_session_grants (organization_id,work_session_id,subject_kind,subject_id,granted_by) values ($1,$2,'user',$3,$4)",
    [f.orgA, sessionId, f.luisId, f.victorId],
  );
  expect(await canRead(f.luisId)).toBe(false);
  expect((await f.luis.request("GET", `/api/v1/work-sessions/${sessionId}`)).status).toBe(404);
  expect((await f.luis.request("POST", `/api/v1/work-sessions/${sessionId}/assign`, {})).status).not.toBe(
    200,
  );
  await setAudience(f.victor, sessionId, { kind: "people", userIds: [owner.userId] });
  expect(await canRead(f.samId)).toBe(false);
  expect(
    (await f.su.query("select mcp_tainted from app.work_sessions where id=$1", [sessionId])).rows[0]
      .mcp_tainted,
  ).toBe(true);
});

it("keeps the retained stream private after a real route revocation and refuses re-export to project memory", async () => {
  const { f, core, sessionId, id, bind } = await setup();
  expect(await bind()).toBe(true);
  const path = `/api/v1/work-sessions/${sessionId}`;
  const readStream = () =>
    core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) => {
      const res = await tx.execute(
        sql`select count(*)::int n from app.stream_events where stream_id=${`ws:${sessionId}`}`,
      );
      return Number(res.rows[0]?.n);
    });
  expect(await readStream()).toBeGreaterThan(0);
  const removed = await f.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${f.samId}`);
  expect(removed.status).toBe(200);
  expect(await readStream()).toBe(0);
  const exported = await f.victor.request("POST", `${path}/memory/propose`, {});
  expect(exported.status).toBe(409);
  expect(exported.body).toMatchObject({ error: { code: "retained_context" } });
  const owner = await core.db.withTenant(
    { organizationId: f.orgA, userId: f.victorId },
    async (tx) =>
      (await tx.execute(sql`select app.mcp_source_refs(${sessionId}::uuid,${f.victorId}::uuid) as refs`))
        .rows[0]?.refs,
  );
  expect(owner).toHaveLength(1);
  const hidden = await core.db.withTenant(
    { organizationId: f.orgB, userId: f.eveId },
    async (tx) =>
      (await tx.execute(sql`select app.mcp_source_refs(${sessionId}::uuid,${f.victorId}::uuid) as refs`))
        .rows[0]?.refs,
  );
  expect(hidden).toBeNull();
});
