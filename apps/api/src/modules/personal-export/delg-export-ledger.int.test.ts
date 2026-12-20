import { createHash, randomUUID } from "node:crypto";
import { Id } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { sharingFixture } from "../../testing-sharing";
import { completePart, intendPart, writePart } from "./part-ledger";
import { partKey } from "./part-store";

const get = sharingFixture();
it("registers exact immutable parts before I/O and preserves even unacknowledged or late objects for cleanup", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  if (!storage) throw new Error("No storage");
  const organizationId = f.orgA,
    userId = f.samId;
  const sessionId = Id.parse(
    (
      await f.su.query("select id from auth.session where user_id=$1 and active_organization_id=$2", [
        userId,
        organizationId,
      ])
    ).rows[0]?.id,
  );
  const exportId = randomUUID(),
    generationId = randomUUID();
  await core.db.withTenant({ organizationId, userId, sessionId }, async (tx) => {
    await tx.execute(sql`insert into app.personal_exports
   (id,organization_id,owner_id,session_id,generation_id,request_key,request_digest,selection_digest,categories,cutoff,deadline_at,included,excluded)
   values(${exportId},${organizationId},${userId},${sessionId},${generationId},${randomUUID()},repeat('a',64),repeat('a',64),array['files'],now(),now()+interval '1 hour',0,'[]'::jsonb)`);
  });
  const lease = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [row] = (await tx.execute(sql`select * from app.delg_claim_export(${exportId},${generationId})`))
      .rows;
    return {
      organizationId,
      exportId,
      generationId,
      attemptId: Id.parse(row?.attempt_id),
      leaseId: Id.parse(row?.lease_id),
    };
  });
  const body = Buffer.from("First private staging bytes");
  const digest = createHash("sha256").update(body).digest("hex");
  const signal = AbortSignal.timeout(30000);
  for (const bad of [
    { generationId: randomUUID() },
    { leaseId: randomUUID() },
    { organizationId: f.orgB },
    { key: "forbidden" },
  ])
    await expect(intendPart(core, { ...lease, ...bad }, 1, body.length, digest)).rejects.toThrow();
  await expect(intendPart(core, lease, 2, body.length, digest)).rejects.toThrow();
  const sent = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const persisted = async () =>
    (
      await f.su.query("select * from app.personal_export_parts where attempt_id=$1 order by part_no", [
        lease.attemptId,
      ])
    ).rows;
  const writer = writePart(
    core,
    {
      ...storage,
      async put(key, data, type, signal) {
        const rows = await persisted();
        expect(rows).toMatchObject([{ written_at: null, part_no: 1, digest }]);
        await storage.put(key, data, type, signal);
        sent.resolve();
        await finish.promise;
      },
    },
    lease,
    1,
    body,
    signal,
  );
  await Promise.race([sent.promise, writer]);
  await expect(intendPart(core, lease, 1, body.length, digest)).rejects.toThrow();
  finish.resolve();
  const part = await writer;
  const key = partKey(part);
  expect((await storage.head(key))?.size).toBe(body.length);
  expect((await persisted())[0]?.written_at).toBeTruthy();
  await expect(completePart(core, lease, part)).rejects.toThrow();
  const pending = await intendPart(core, lease, 2, body.length, digest);
  expect(await storage.head(partKey(pending))).toBeNull();
  await core.db.withTenant({ organizationId, userId, sessionId }, async (tx) => {
    await tx.execute(
      sql`update app.personal_exports set status='cancelled',reason='cancelled',retired_at=now() where id=${exportId}`,
    );
  });
  await storage.put(partKey(pending), body, "application/octet-stream");
  await expect(completePart(core, lease, pending)).rejects.toThrow();
  await expect(intendPart(core, lease, 3, body.length, digest)).rejects.toThrow();
  expect((await persisted()).map((row) => !!row.written_at)).toEqual([true, false]);
  const cleanup = await core.db.withTenant({ organizationId, userId: null }, (tx) =>
    tx.execute(sql`select * from app.delg_export_cleanup(${exportId})`),
  );
  expect(cleanup.rows.map((row) => row.part_id).sort()).toEqual([part.partId, pending.partId].sort());
  await storage.remove([key, partKey(pending)]);
}, 60000);
