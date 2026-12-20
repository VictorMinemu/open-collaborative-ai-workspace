import { MINI_APP_ACTION_PATH, MiniAppMount, MiniAppPublicResponse, MiniAppRpcReply } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SkillsStack } from "../../testing-skills";
import { activePublic, publicOrigin, publicPath, publicStack } from "./public-fixtures";
import { appRoute } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await publicStack();
});
afterAll(async () => s?.stop());

function send(payload: object) {
  return s.stack.built.app.inject({
    method: "POST",
    url: MINI_APP_ACTION_PATH,
    headers: {
      host: new URL(publicOrigin).host,
      origin: publicOrigin,
      "sec-fetch-site": "same-origin",
      "sec-fetch-dest": "empty",
      "content-type": "application/json",
    },
    payload,
  });
}
async function open(handle: string) {
  const res = await send({ op: "open", handle });
  expect(res.statusCode).toBe(200);
  const data = MiniAppPublicResponse.parse(res.json());
  if (!("attempt" in data)) throw new Error("Expected a submission attempt");
  return data.attempt;
}
async function count(appId: string) {
  return (await s.su.query("select count(*)::int n from app.mini_app_submissions where app_id=$1", [appId]))
    .rows[0].n;
}
const submit = (handle: string, attempt: string, message = "Synthetic note") => ({
  op: "submit",
  attempt,
  handle,
  values: { message },
});
it("accepts exactly one row and one audit for identical concurrent submissions, with no receipt details", async () => {
  const { appId, handle, scope, grant, control } = await activePublic(s, true);
  const attempt = await open(handle);
  const body = submit(handle, attempt);
  const sends = await Promise.all([send(body), send(body)]);
  for (const res of sends) {
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ submitted: true });
  }
  for (const payload of [
    submit(handle, attempt, "changed"),
    { ...body, values: { ...body.values, author: s.samId } },
    { ...body, values: {} },
    { ...body, values: { message: true } },
    submit(handle, handle),
    { op: "get", handle },
  ]) {
    expect((await send(payload)).statusCode).toBe(404);
  }
  expect(await count(appId)).toBe(1);
  const audit = await s.su.query(
    "select * from app.audit_events where resource_id=$1 and action='mini_app.public_submitted'",
    [appId],
  );
  expect(audit.rowCount).toBe(1);
  for (const sensitive of [handle, attempt, body.values.message])
    expect(JSON.stringify(audit.rows) + s.logs.join("")).not.toContain(sensitive);
  const path = appRoute(appId);
  const { mountId, handle: member } = MiniAppMount.parse(
    await ok(s.ana.request("POST", path + "/mounts", { scope })),
  );
  const query = {
    mountId,
    scope,
    handle: member,
    seq: 1,
    call: { op: "ocw.db.query", alias: "contact", query: { count: true } },
  };
  const reply = MiniAppRpcReply.parse(await ok(s.ana.request("POST", path + "/rpc", query)));
  expect(reply.result).toMatchObject({
    kind: "page",
    count: 1,
    rows: [{ own: false, editable: false, untrusted: true, values: body.values }],
  });
  for (const client of [s.mia, s.sam, s.leo]) {
    expect((await client.request("POST", path + "/mounts", { scope })).status).not.toBe(200);
  }
  await s.su.query("delete from app.mini_app_grants where id=$1", [grant]);
  expect((await s.ana.request("POST", path + "/rpc", { ...query, seq: 2 })).status).not.toBe(200);
  await ok(s.sam.request("POST", publicPath(appId) + "/revoke", control));
  expect((await send(body)).statusCode).toBe(404);
});

it("never re-creates a missing or expired receipt, even while the original link is live", async () => {
  const { appId, handle, link } = await activePublic(s, true);
  expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
  const attempt = await open(handle);
  const original = submit(handle, attempt);
  expect((await send(original)).statusCode).toBe(200);
  const result = await s.su.query(
    "select to_jsonb(a)::text as record from app.mini_app_attempts a where link_id=$1",
    [link.id],
  );
  expect(result.rows[0].record).not.toContain(attempt);
  await s.su.query(
    "update app.mini_app_attempts set created_at=now()-interval '26 hours',expires_at=now()-interval '2 hours' where link_id=$1",
    [link.id],
  );
  expect((await send(original)).statusCode).toBe(404);
  const sweep = await s.stack.built.core.db.withTenant(
    { organizationId: s.orgA, userId: null },
    async (tx) =>
      (await tx.execute<{ removed: number }>(sql`select app.sweep_mini_app_metadata() as removed`)).rows[0]
        ?.removed,
  );
  expect(sweep).toBeGreaterThanOrEqual(1);
  const after = await s.su.query("select 1 from app.mini_app_attempts where link_id=$1", [link.id]);
  expect(after.rows).toHaveLength(0);
  expect(await count(appId)).toBe(1);
  expect((await send(original)).statusCode).toBe(404);
  expect((await send(submit(handle, await open(handle)))).statusCode).toBe(200);
  expect(await count(appId)).toBe(2);
});

it("binds a new attempt to the exact form and rotation and serializes the final remaining row", async () => {
  const { appId, handle, control } = await activePublic(s, true);
  const other = await activePublic(s, true);
  const attempt = await open(handle);
  expect((await send(submit(other.handle, attempt))).statusCode).toBe(404);
  const rotated = await ok(s.sam.request("POST", publicPath(appId) + "/rotate", control));
  const next = new URL(rotated.url).hash.slice(1);
  expect((await send(submit(next, attempt))).statusCode).toBe(404);
  const first = await open(next),
    second = await open(next);
  await s.su.query("update app.mini_app_usage set live_rows=999 where app_id=$1", [appId]);
  const both = await Promise.all([send(submit(next, first)), send(submit(next, second))]);
  expect(both.map((r) => r.statusCode).sort()).toEqual([200, 404]);
  expect(await count(appId)).toBe(1);
});
