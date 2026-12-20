import { randomUUID } from "node:crypto";
import { CreatePersonalBotResponse } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { keysBarrier, keysFixture } from "../../testing-keys";

const setup = keysFixture();
it("retires the affected generation and permission receipts even if the member is restored", async () => {
  const { stack, sam, samId, danaId, orgA, su, victor, sales } = setup();
  const core = stack.built.core,
    auth = await core.identity.authenticate({ cookie: sam.cookieHeader });
  if (!auth?.sessionId) throw new Error("Fixture needs the active owner's browser");
  const personal = await sam.request("POST", "/api/v1/agents/personal", {});
  const {
    agent: { id: keeperId },
    dmId: dm,
  } = CreatePersonalBotResponse.parse(personal.body);
  await su.query(
    "update app.agents set status='ready' where id=$1 and scope='personal' and owner_user_id=$2",
    [keeperId, samId],
  );
  const job = randomUUID(),
    generation = randomUUID(),
    mandate = randomUUID(),
    review = randomUUID(),
    part = randomUUID();
  await core.db.withTenant(auth, async (tx) => {
    await tx.execute(sql`insert into app.delegated_mandates(id,organization_id,requester_id,agent_id,operation,unit_id,fields,session_id,policy_revision,expires_at)
      values (${mandate},${orgA},${samId},${keeperId},'create',${sales},array['name'],${auth.sessionId},1,now()+interval '1 day')`);
    await tx.execute(sql`insert into app.transfer_receipts(id,organization_id,owner_id,session_id,conversation_id,recipient_id,source_revision,audience_digest,policy_digest,text_digest,commitment,kind,excerpts,"references",delivery_id,expires_at,retain_until)
      values(${review},${orgA},${samId},${auth.sessionId},${dm},${danaId},repeat('a',64),repeat('a',64),repeat('a',64),repeat('a',64),repeat('a',64),'invite','[]','[]',${randomUUID()},now()+interval '5 minutes',now()+interval '1 hour')`);
    await tx.execute(sql`insert into app.personal_exports(id,organization_id,owner_id,session_id,generation_id,request_key,request_digest,selection_digest,categories,cutoff,deadline_at,included,excluded)
      values(${job},${orgA},${samId},${auth.sessionId},${generation},${randomUUID()},repeat('a',64),repeat('a',64),array['files'],now(),now()+interval '1 hour',0,'[]')`);
  });
  const worker = { organizationId: orgA };
  const lease = await core.db.withTenant(
    worker,
    async (tx) => (await tx.execute(sql`select * from app.delg_claim_export(${job},${generation})`)).rows[0],
  );
  if (!lease) throw new Error("Missing lease");
  await su.query(
    "insert into app.personal_export_parts (id,organization_id,attempt_id,export_id,generation_id,part_no,bytes,digest,write_until) values ($1,$2,$3,$4,$5,1,8,repeat('b',64),now()+interval '1 minute')",
    [part, orgA, lease.attempt_id, job, generation],
  );
  const barrier = keysBarrier();
  const publishing = core.db.withTenant(worker, async (tx) => {
    const renew = () =>
      tx.execute(
        sql`select app.delg_export_owner(${job},${generation},${lease.attempt_id},${lease.lease_id},false) as owner`,
      );
    expect((await renew()).rows).toEqual([{ owner: samId }]);
    await barrier.pause();
  });
  await barrier.entered;
  const deactivate = victor.request("POST", `/api/v1/members/${samId}/deactivate`);
  barrier.release();
  await publishing;
  expect((await deactivate).status).toBe(200);
  expect((await victor.request("POST", `/api/v1/members/${samId}/reactivate`)).status).toBe(200);
  const stale = await core.db.withTenant(worker, (tx) =>
    tx.execute(
      sql`select app.delg_export_owner(${job},${generation},${lease.attempt_id},${lease.lease_id},true) as owner`,
    ),
  );
  expect(stale.rows).toEqual([{ owner: null }]);
  const cleanup = await core.db.withTenant(worker, (tx) =>
    tx.execute(sql`select * from app.delg_export_cleanup(${job})`),
  );
  expect(cleanup.rows).toMatchObject([{ part_id: part }]);
  const result = await su.query(
    "select m.status as mandate,e.status as job,t.cancelled_at is not null as retired from app.delegated_mandates m,app.personal_exports e,app.transfer_receipts t where m.id=$1 and e.id=$2 and t.id=$3",
    [mandate, job, review],
  );
  expect(result.rows).toEqual([{ mandate: "revoked", job: "changed", retired: true }]);
});
it("keeps a different member's inventory usable on a role change and serializes access revisions", async () => {
  const { stack, dana, danaId, luisId, orgA, victor } = setup();
  const core = stack.built.core,
    auth = await core.identity.authenticate({ cookie: dana.cookieHeader });
  if (!auth?.sessionId) throw new Error("Missing browser");
  const job = randomUUID();
  const epoch = () =>
    core.db.withTenant(auth, async (tx) =>
      Number((await tx.execute(sql`select app.share_epoch(false) as revision`)).rows[0]?.revision),
    );
  await core.db.withTenant(auth, (tx) =>
    tx.execute(sql`insert into app.personal_exports(id,organization_id,owner_id,session_id,generation_id,request_key,request_digest,selection_digest,categories,cutoff,deadline_at,included,excluded)
      values(${job},${orgA},${danaId},${auth.sessionId},${randomUUID()},${randomUUID()},repeat('a',64),repeat('a',64),array['tasks'],now(),now()+interval '1 hour',0,'[]')`),
  );
  const before = await epoch();
  expect(
    (await victor.request("PATCH", `/api/v1/members/${luisId}/role`, { role: "developer" })).status,
  ).toBe(200);
  expect(await epoch()).toBeGreaterThan(before);
  const status = async () =>
    (
      await core.db.withTenant(auth, (tx) =>
        tx.execute(sql`select status from app.personal_exports where id=${job}`),
      )
    ).rows[0]?.status;
  expect(await status()).toBe("queued");
  expect(
    (await victor.request("PATCH", `/api/v1/members/${danaId}/role`, { role: "developer" })).status,
  ).toBe(200);
  expect(await status()).toBe("changed");
});
