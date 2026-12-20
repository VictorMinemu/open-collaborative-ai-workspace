import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  callFor,
  decideAs,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";

let f: Fixture;
const PUSH = "/api/v1/me/approval-push";
beforeAll(async () => {
  f = await startToolApprovalFixture();
}, 180000);
afterAll(() => stopToolApprovalFixture(f));
async function proposal() {
  return requiredId(await callFor(f, await seedTurn(f), { text: randomUUID() }));
}
async function alerts(id: string) {
  return (
    await f.su.query<{ id: string; user_id: string; state: string; silent: boolean; title: string }>(
      `select id,user_id,state,silent,title from app.notices where dedupe_key=$1 and kind='approval.waiting'`,
      [`approval:${id}`],
    )
  ).rows;
}

it("alerts just the live deciders, ignores the digest and closes the same notice on every decider's stream", async () => {
  await setRule(f, { mode: "always", approverKind: "users", approverUserIds: [f.martaId, f.victorId] });
  await f.su.query(
    "insert into app.person_preferences(organization_id,user_id,digest_enabled) values ($1,$2,true) on conflict(organization_id,user_id) do update set digest_enabled=true",
    [f.orgA, f.martaId],
  );
  const id = await proposal();
  const waiting = await alerts(id);
  expect(waiting.map((a) => a.user_id).sort()).toEqual([f.martaId, f.victorId].sort());
  for (const item of waiting) {
    expect(item).toMatchObject({ state: "open", silent: false, title: "Your approval is needed" });
    const owner = item.user_id === f.martaId ? f.marta : f.victor;
    const path = `/api/v1/me/notices/${item.id}`;
    expect((await ok(owner.request("GET", path))).link).toEqual({ kind: "approval", approvalId: id });
    for (const client of [f.sam, f.eve]) expect((await client.request("GET", path)).status).toBe(404);
  }
  const close = "select * from app.resolve_approval_notices('approval',$1)";
  await f.su.query("select set_config('app.organization_id',$1,false)", [f.orgA]);
  expect((await f.su.query(close, [id])).rowCount).toBe(0);
  await ok(decideAs(f, f.marta, id, "approved"));
  expect((await alerts(id)).map((a) => a.state)).toEqual(["done", "done"]);
  for (const item of waiting) {
    const evs = (
      await f.su.query(
        "select stream_id,payload from app.stream_events where type='notice.updated' and payload->>'noticeId'=$1",
        [item.id],
      )
    ).rows;
    expect(evs).toEqual([
      { stream_id: `user:${item.user_id}`, payload: { noticeId: item.id, state: "done" } },
    ]);
  }
  expect(
    (
      await f.victor.request("POST", `/api/v1/approvals/${id}/decision`, {
        outcome: "denied",
        actionHash: "0".repeat(64),
      })
    ).status,
  ).not.toBe(200);
});
it("a late job cannot close a pending approval or a neighbor's notice, and expires it just once", async () => {
  await setRule(f, { mode: "always" });
  const id = await proposal();
  expect(await alerts(id)).toHaveLength(1);
  const run = async (org: string) => {
    await f.su.query("select set_config('app.organization_id',$1,false)", [org]);
    return (await f.su.query("select * from app.resolve_approval_notices('approval',$1)", [id])).rowCount;
  };
  expect(await run(f.orgA)).toBe(0);
  await f.su.query(
    "update app.approval_requests set created_at=now()-interval '1 day',expires_at=now()-interval '1 minute' where id=$1",
    [id],
  );
  expect(await run(f.orgB)).toBe(0);
  expect(await run(f.orgA)).toBe(1);
  expect(await run(f.orgA)).toBe(0);
  expect((await alerts(id))[0]?.state).toBe("done");
});
export function subscription() {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(60).toString("base64url")}`,
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: key.getPublicKey().toString("base64url") },
  };
}
it("binds background delivery to this member and session, seals the endpoint and validates the push provider", async () => {
  const sub = subscription();
  const before = await ok(f.sam.request("GET", PUSH));
  expect(before).toMatchObject({ enabled: false, publicKey: expect.stringMatching(/^B[\w-]{86}$/) });
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/example",
    "https://127.0.0.1/foo",
    "https://web.push.apple.com.attacker.test/foo",
    "https://fcm.googleapis.com/admin",
    "https://invalid@fcm.googleapis.com/fcm/send/example",
  ]) {
    expect((await f.sam.request("PUT", PUSH, { ...sub, endpoint })).status).toBe(400);
  }
  expect(
    (await f.sam.request("PUT", PUSH, { ...sub, keys: { ...sub.keys, p256dh: "A".repeat(87) } })).status,
  ).toBe(400);
  for (let i = 0; i < 2; i++) await ok(f.sam.request("PUT", PUSH, sub));
  expect(await ok(f.sam.request("GET", PUSH))).toEqual({ ...before, enabled: true });
  for (const client of [f.victor, f.eve]) expect((await ok(client.request("GET", PUSH))).enabled).toBe(false);
  const rows = (
    await f.su.query(
      "select p.*,s.* from app.approval_push_subscriptions p join app.secrets s on s.id=p.secret_id where p.user_id=$1",
      [f.samId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  for (const secret of [sub.keys.auth, sub.endpoint, sub.keys.p256dh]) {
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(f.stack.logs.join("")).not.toContain(secret);
  }
  await ok(f.sam.request("DELETE", PUSH));
  expect((await ok(f.sam.request("GET", PUSH))).enabled).toBe(false);
  expect((await f.su.query("select id from app.secrets where id=$1", [rows[0].secret_id])).rowCount).toBe(0);
});
