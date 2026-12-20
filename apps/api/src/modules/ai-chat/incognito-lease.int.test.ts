import { afterAll, beforeAll, expect, it } from "vitest";
import { startPrivateWorld } from "../../testing-private-chat";
import { ok } from "../../testing-sandbox";
import { invite } from "../../testing-workzone";

let w: Awaited<ReturnType<typeof startPrivateWorld>>;
beforeAll(async () => {
  w = await startPrivateWorld();
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("binds a non-sliding thirty minute session to a single authenticated login, records no ordinary chat, and ends once", async () => {
  const lease = await w.open(),
    key = { leaseId: lease.leaseId };
  expect(Date.parse(lease.expiresAt) - Date.parse(lease.openedAt)).toBe(1800000);
  expect(await ok(w.control("status", key))).toMatchObject({
    ...key,
    expiresAt: lease.expiresAt,
    state: "open",
  });
  const peer = await invite(w.stack, w.user, "peer@private.test", "Peer", "developer");
  expect((await peer.client.request("POST", w.base + "/status", key)).status).toBe(404);
  const blocked = await w.su.query("select count(*) from app.conversations where id=$1", [lease.leaseId]);
  expect(Number(blocked.rows[0].count)).toBe(0);
  await expect(
    w.su.query("update app.private_sessions set expires_at=expires_at+interval '1 hour' where id=$1", [
      lease.leaseId,
    ]),
  ).rejects.toThrow();
  for (let i = 0; i < 2; i++) expect(await ok(w.control("end", key))).toMatchObject({ state: "ended" });
  const refused = await w.turn(lease.leaseId, "after close");
  expect(refused.status).toBe(409);
  expect(await w.attempts(lease.leaseId)).toHaveLength(0);
});
it("lost review closes a visible lease, and a restored declaration cannot reopen it", async () => {
  const key = { leaseId: (await w.open()).leaseId };
  w.stack.built.core.env.OCW_INCOGNITO_REVIEWS = [];
  expect(await ok(w.control("status", key))).toMatchObject({ state: "ended" });
  w.stack.built.core.env.OCW_INCOGNITO_REVIEWS = [w.review];
  expect(await ok(w.control("status", key))).toMatchObject({ state: "ended" });
});

it("refuses an expired, uncollected lease at the database boundary, then recovers a stranded numeric claim once", async () => {
  const l = await w.open();
  const r = await w.su.query(
    `insert into app.private_sessions(organization_id,owner_user_id,login_id,model_ref,review_id,opened_at,expires_at)
 select organization_id,owner_user_id,login_id,model_ref,review_id,now()-interval '30 minutes',now() from app.private_sessions where id=$1 returning id`,
    [l.leaseId],
  );
  const id = String(r.rows[0].id);
  expect((await w.turn(id, "Late")).status).toBe(409);
  expect((await ok(w.control("status", { leaseId: id }))).state).toBe("ended");
  expect(await w.attempts(id)).toHaveLength(0);
  const stale = await w.su.query(
    `insert into app.usage_attempts(organization_id,owner_user_id,producer,execution_key,ordinal,grant_id,backend,provider,model_id,policy_day,state,created_at)
 values($1,$2,'private',$3,1,$3,'mock','mock','mock-1',current_date,'dispatched',now()-interval '2 hours') returning id`,
    [w.organizationId, w.userId, id],
  );
  await w.stack.built.core.db.pool.query("select app.expire_chmu(10)");
  const receipt = await w.su.query("select state,ledger_id from app.usage_attempts where id=$1", [
    stale.rows[0].id,
  ]);
  expect(receipt.rows).toEqual([{ state: "in_doubt", ledger_id: null }]);
});
it("revoking a synthetic login closes its open private sessions even before expiry", async () => {
  const lease = await w.open();
  const login = await w.su.query("select login_id from app.private_sessions where id=$1", [lease.leaseId]);
  const result = await w.su.query(
    "update auth.session set expires_at=now()-interval '1 second' where id=$1",
    [login.rows[0].login_id],
  );
  expect(result.rowCount).toBe(1);
  await w.stack.built.core.db.pool.query("select app.expire_chmu(50)");
  expect(
    (
      await w.su.query("select ended_at is not null as ended from app.private_sessions where id=$1", [
        lease.leaseId,
      ])
    ).rows,
  ).toEqual([{ ended: true }]);
});
