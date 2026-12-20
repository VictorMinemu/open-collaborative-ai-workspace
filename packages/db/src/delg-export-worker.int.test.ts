import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { type DelgFixture, delgDatabase } from "./delg-fixture";

const setup = delgDatabase();
function enqueue(f: DelgFixture) {
  const { as } = setup(),
    job = randomUUID(),
    generation = randomUUID();
  return as(
    f.owner,
    async (tx) => {
      await tx.execute(sql`insert into app.personal_exports
      (id,organization_id,owner_id,session_id,generation_id,request_key,request_digest,selection_digest,categories,cutoff,deadline_at,included,excluded)
      values(${job},${f.org},${f.owner},${f.session},${generation},${randomUUID()},repeat('a',64),repeat('a',64),
      array['files'],now(),now()+interval '1 hour',0,'[]'::jsonb)`);
      return { job, generation };
    },
    f,
    f.session,
  );
}

it("rejects a forged owner, immutable inventory rewrite and reopening a retired generation", async () => {
  const { a, as } = setup();
  await expect(
    as(
      a.owner,
      (tx) =>
        tx.execute(
          sql`update app.personal_exports set retired_at=null,reason=null,status='queued' where id=${a.job}`,
        ),
      a,
      a.session,
    ),
  ).rejects.toThrow();
  await expect(
    as(
      a.owner,
      (tx) =>
        tx.execute(sql`insert into app.personal_export_items(organization_id,export_id,generation_id,ordinal,source_kind,source_id,revision_digest,provenance_digest,permission_digest)
    values(${a.org},${a.job},${a.generation},2,'saved',${a.saved},repeat('b',64),repeat('b',64),repeat('b',64))`),
      a,
      a.session,
    ),
  ).rejects.toThrow();
  await expect(
    as(
      a.owner,
      (tx) =>
        tx.execute(sql`insert into app.personal_exports
      (organization_id,owner_id,session_id,generation_id,request_key,request_digest,selection_digest,categories,cutoff,deadline_at,included,excluded)
      values(${a.org},${a.owner},${randomUUID()},${randomUUID()},${randomUUID()},repeat('a',64),repeat('a',64),array['files'],now(),now()+interval '1 hour',0,'[]')`),
      a,
      a.session,
    ),
  ).rejects.toThrow();
});
it("limits discovery to opaque pairs and never promotes a browser to a worker", async () => {
  const { as, app, a, b } = setup();
  const due = await app.pool.query("select * from app.delg_due_exports()");
  expect(due.rows).toHaveLength(2);
  expect(due.rows).toEqual(
    expect.arrayContaining([
      { organization_id: a.org, export_id: a.job },
      { organization_id: b.org, export_id: b.job },
    ]),
  );
  for (const id of [a.owner, a.admin, null])
    expect((await as(id, (tx) => tx.execute(sql`select * from app.delg_due_exports()`))).rows).toEqual([]);
  for (const f of [a, b]) {
    const rows = await as(null, (tx) => tx.execute(sql`select * from app.delg_export_cleanup(${f.job})`), f);
    expect(rows.rows).toMatchObject([
      { part_id: f.part, attempt_id: f.attempt, generation_id: f.generation, part_no: 1 },
    ]);
    expect(rows.rows[0]).not.toHaveProperty("owner_id");
    expect(
      (await as(f.owner, (tx) => tx.execute(sql`select * from app.delg_export_cleanup(${f.job})`), f))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await as(
          null,
          (tx) => tx.execute(sql`select * from app.delg_export_cleanup(${f.job})`),
          f === a ? b : a,
        )
      ).rowCount,
    ).toBe(0);
  }
});
it("leases only once to the matching tenant, rejects old generations, and permits a fresh owner request", async () => {
  const { a, b, as } = setup();
  const { job, generation } = await enqueue(a);
  const claim = (who: string | null, f = a, g = generation) =>
    as(who, (tx) => tx.execute(sql`select * from app.delg_claim_export(${job},${g})`), f);
  for (const id of [a.owner, a.admin, a.reader]) expect((await claim(id)).rows).toEqual([]);
  expect((await claim(null, b)).rows).toEqual([]);
  expect((await claim(null, a, a.generation)).rows).toEqual([]);
  const leases = (await Promise.all([claim(null), claim(null)])).flatMap((r) => r.rows);
  expect(leases).toMatchObject([{ owner_id: a.owner }]);
  const attempt = String(leases[0]?.attempt_id),
    lease = String(leases[0]?.lease_id);
  const owner = async (l = lease, w: string | null = null, f = a) =>
    (
      await as(
        w,
        (tx) =>
          tx.execute(sql`select app.delg_export_owner(${job},${generation},${attempt},${l},true) actor`),
        f,
      )
    ).rows[0]?.actor;
  expect(await owner()).toBe(a.owner);
  expect(await owner(randomUUID())).toBeNull();
  expect(await owner(lease, a.owner)).toBeNull();
  expect(await owner(lease, null, b)).toBeNull();
  await as(
    a.owner,
    (tx) =>
      tx.execute(
        sql`update app.personal_exports set retired_at=clock_timestamp(),reason='cancelled',status='cancelled' where id=${job}`,
      ),
    a,
    a.session,
  );
  expect(await owner()).toBeNull();
  const retry = await enqueue(a);
  expect(retry.generation).not.toBe(generation);
  expect((await claim(null)).rows).toEqual([]);
});
it("refuses expired workers and retains exact cleanup identifiers after deactivation", async () => {
  const { b, m, as } = setup();
  const { job, generation } = await enqueue(b);
  const rows = await as(
    null,
    (tx) => tx.execute(sql`select * from app.delg_claim_export(${job},${generation})`),
    b,
  );
  const attempt = String(rows.rows[0]?.attempt_id),
    lease = String(rows.rows[0]?.lease_id);
  await m.query(
    "update app.personal_export_attempts set created_at=now()-interval '3 minutes', heartbeat_at=now()-interval '2 minutes',lease_until=now()-interval '1 second' where id=$1",
    [attempt],
  );
  const expired = await as(
    null,
    (tx) =>
      tx.execute(sql`select app.delg_export_owner(${job},${generation},${attempt},${lease},true) actor`),
    b,
  );
  expect(expired.rows[0]?.actor).toBeNull();
  await m.query("update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2", [
    b.org,
    b.owner,
  ]);
  const rows2 = await as(null, (tx) => tx.execute(sql`select * from app.delg_export_cleanup(${b.job})`), b);
  expect(rows2.rows).toMatchObject([{ part_id: b.part }]);
  expect((await as(b.owner, (tx) => tx.execute(sql`select * from app.personal_exports`), b)).rows).toEqual(
    [],
  );
});
