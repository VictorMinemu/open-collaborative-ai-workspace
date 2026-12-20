import { randomUUID } from "node:crypto";
import { MiniAppMount, MiniAppRpcReply, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { grantedRelease, miniAppStack, secondAna } from "./fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());
it("gates every RPC verb by the host-only session, strictly sequenced request and current grant", async () => {
  const { scope, grantId } = await grantedRelease(s);
  const path = "/api/v1/mini-apps/" + scope.appId;
  const post = (op: string, body: unknown) => s.ana.request("POST", path + "/" + op, body);
  const open = async () => MiniAppMount.parse(await ok(post("mounts", { scope })));
  await fails(s.sam.request("POST", path + "/mounts", { scope }), 404);
  const { mountId, handle } = await open();
  const ref = { mountId, handle, scope };
  const other = await open();
  const another = await secondAna(s);
  const read = { op: "ocw.db.query", alias: "visits", query: { count: true } };
  const one = { ...ref, seq: 1, call: read };
  await fails(another.request("POST", path + "/rpc", one), 404);
  await fails(s.leo.request("POST", path + "/rpc", one), 404);
  await fails(post("rpc", { ...one, actorId: s.samId }), 400);
  await fails(post("rpc", { ...one, call: { ...read, url: "https://example.invalid" } }), 400);
  await fails(post("rpc", { ...one, handle: other.handle }), 404);
  await fails(post("rpc", { ...one, seq: 2 }), 409);
  const rpc = async <T extends { op: string; alias: string }>(
    seq: number,
    call: T,
    confirmation?: unknown,
  ) => {
    const reply = MiniAppRpcReply.parse(await ok(post("rpc", { ...ref, seq, call, confirmation })));
    expect(reply).toMatchObject({ scope, mountId, seq, op: call.op, alias: call.alias });
    expect(reply).not.toHaveProperty("handle");
    return reply.result;
  };
  expect(await rpc(1, read)).toMatchObject({ kind: "page", rows: [], count: 0 });
  await fails(post("rpc", one), 409);
  const alias = "visits";
  expect(await rpc(2, { op: "ocw.db.subscribe", alias })).toEqual({ kind: "subscription", active: true });
  const create = { op: "ocw.db.create", alias, values: sampleVisit };
  await fails(post("rpc", { ...ref, seq: 3, call: create }), 400);
  const confirm = () => ({ id: randomUUID(), issuedAt: new Date().toISOString() });
  const ticket = confirm();
  const saved = await rpc(3, create, ticket);
  if (saved.kind !== "saved") throw new Error("Expected save");
  expect(await rpc(4, create, ticket)).toEqual(saved);
  const id = saved.id;
  expect(await rpc(5, { op: "ocw.db.get", alias, id })).toMatchObject({
    kind: "page",
    rows: [{ id, version: 1, values: sampleVisit }],
  });
  const update = { op: "ocw.db.update", alias, id, version: 1, values: { priority: 8 }, unset: [] };
  expect(await rpc(6, update, confirm())).toEqual({ kind: "saved", id, version: 2 });
  expect(await rpc(7, update, confirm())).toEqual({ kind: "error", code: "conflict" });
  expect(await rpc(8, { op: "ocw.db.delete", alias, id, version: 2 }, confirm())).toMatchObject({
    kind: "saved",
    id,
  });
  expect(await rpc(9, { op: "ocw.db.unsubscribe", alias })).toEqual({ kind: "subscription", active: false });
  expect(await ok(post("renew", ref))).toMatchObject({ lastCall: 9 });
  await ok(post("close", ref));
  await fails(post("rpc", { ...one, seq: 10 }), 404);
  await s.su.query("delete from app.mini_app_grants where id=$1", [grantId]);
  await fails(post("renew", { ...ref, mountId: other.mountId, handle: other.handle }), 404);
  expect(s.logs.join("")).not.toContain(handle);
});
