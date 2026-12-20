import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { delgDatabase } from "./delg-fixture";

const setup = delgDatabase();
it("binds the requester and private session without turning a request into authority", async () => {
  const { a, as, b } = setup();
  const request = (id: string, agent = a.actor, session: string | null = a.session) =>
    as(
      id,
      (tx) =>
        tx.execute(sql`insert into app.delegated_mandates
   (organization_id,requester_id,agent_id,operation,unit_id,fields,session_id,policy_revision,expires_at)
   values (${a.org},${a.owner},${agent},'create',${a.unit},array['name'],${a.session},1,clock_timestamp()+interval '1 day') returning status`),
      a,
      session,
    );
  for (const promise of [
    () => request(a.admin),
    () => request(a.owner, a.team),
    () => request(a.owner, b.actor),
    () => request(a.owner, a.actor, null),
  ])
    await expect(promise()).rejects.toThrow();
  expect((await request(a.owner)).rows).toEqual([{ status: "requested" }]);
  await expect(
    as(
      a.owner,
      (tx) =>
        tx.execute(sql`update app.delegated_mandates set status='active',confirmed_by=${a.admin},
    confirmed_at=clock_timestamp(),authority_digest=repeat('a',64),revision=revision+1 where id=${a.mandate}`),
      a,
      a.session,
    ),
  ).rejects.toThrow();
  await expect(
    as(a.admin, (tx) =>
      tx.execute(sql`update app.delegated_mandates set fields=array['description'] where id=${a.mandate}`),
    ),
  ).rejects.toThrow();
});
it("allows only one competing end and never reopens a retired mandate", async () => {
  const { a, as, m } = setup();
  const session = randomUUID();
  await m.query(
    "insert into auth.session (id,user_id,token,active_organization_id,expires_at) values ($1,$2,$3,$4,now()+interval '1 hour')",
    [session, a.admin, randomUUID(), a.org],
  );
  const end = (admin: boolean) =>
    as(
      admin ? a.admin : a.owner,
      (tx) =>
        tx.execute(sql`update app.delegated_mandates set status=${admin ? "declined" : "revoked"},revision=revision+1,
    ended_at=clock_timestamp() where id=${a.mandate} and revision=1 and status='requested' returning id`),
      a,
      admin ? session : a.session,
    );
  const outcomes = await Promise.all([end(false), end(true)]);
  expect(outcomes.map((r) => r.rowCount).sort()).toEqual([0, 1]);
  await expect(
    as(
      a.owner,
      (tx) =>
        tx.execute(
          sql`update app.delegated_mandates set status='requested',ended_at=null,revision=revision+1 where id=${a.mandate}`,
        ),
      a,
      a.session,
    ),
  ).rejects.toThrow();
});
it("keeps an expired attempt, final result, prior consent, and released incident immutable", async () => {
  const { a, as } = setup();
  for (const q of [
    sql`update app.delegated_actions set result='applied' where approval_id=${a.approval}`,
    sql`update app.delegated_targets set released_at=null where mandate_id=${a.mandate}`,
    sql`update app.adaptive_rules set ended_at=null,revision=revision+1,owner_session_id=${a.session},enrolled_at=clock_timestamp() where id=${a.rule}`,
    sql`update app.adaptive_activations set ended_at=null,epoch=epoch+1 where rule_id=${a.rule}`,
    sql`update app.adaptive_claims set settled_at=null,result=null where prediction_id=${a.prediction}`,
    sql`update app.adaptive_holds set reason='excluded' where prediction_id=${a.prediction}`,
    sql`update app.adaptive_predictions set eligible=true where id=${a.prediction}`,
    sql`update app.adaptive_decisions set outcome='approved' where prediction_id=${a.prediction}`,
    sql`update app.adaptive_releases set acknowledged_by=${a.owner}`,
  ])
    await expect(as(a.owner, (tx) => tx.execute(q), a, a.session)).rejects.toThrow();
});
it("rejects manufactured reviewer signatures, duplicate observations, stale activation epochs and unguarded claims", async () => {
  const { a, as, app } = setup();
  for (const table of [
    "adaptive_predictions",
    "adaptive_decisions",
    "adaptive_effects",
    "adaptive_releases",
    "adaptive_activations",
    "adaptive_claims",
  ]) {
    const r = await app.pool.query("select has_table_privilege(current_user,$1,'INSERT') allowed", [
      `app.${table}`,
    ]);
    expect(r.rows[0].allowed, table).toBe(false);
  }
  const write = (reviewer: string) =>
    as(reviewer, (tx) =>
      tx.execute(sql`insert into app.adaptive_decisions
    (organization_id,prediction_id,rule_id,reviewer_id,decision_ms,action_digest,outcome)
    values (${a.org},${a.prediction},${a.rule},${reviewer},5000,repeat('a',64),'approved')`),
    );
  const attempts = await Promise.allSettled([write(a.reviewer), write(a.otherReviewer)]);
  expect(attempts.map((x) => x.status)).toEqual(["rejected", "rejected"]);
  const old = await as(a.owner, (tx) =>
    tx.execute(sql`select result,started_at from app.adaptive_claims where prediction_id=${a.prediction}`),
  );
  expect(old.rows).toEqual([{ result: "timeout", started_at: null }]);
});
