import { randomUUID } from "node:crypto";
import { RoutingDraft } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
const path = "/api/v1/coordination/draft";
it("keeps drafts private, rejects stale edits and consumes exactly the reviewed version", async () => {
  const { s } = f.get();
  const payload = { recipientId: s.samId, kind: "notice", subject: "Stock arrived", dueAt: null };
  const save = (version: number, data: unknown) =>
    s.victor.request("POST", path, { version, payload: data }) as Promise<Res>;
  const read = async (who: typeof s.sam) =>
    RoutingDraft.parse(await ok(who.request("GET", path) as Promise<Res>));
  expect((await save(0, { ...payload, recipientId: s.eveId })).status).toBe(404);
  await ok(save(0, payload));
  expect((await read(s.sam)).payload).toBeNull();
  expect((await read(s.eve)).payload).toBeNull();
  const saved = await read(s.victor);
  expect(saved.payload).toEqual(payload);
  expect((await save(0, null)).status).toBe(409);
  const send = (version: number) =>
    s.victor.request("POST", "/api/v1/coordination", {
      ...payload,
      requestId: randomUUID(),
      draftVersion: version,
    }) as Promise<Res>;
  await ok(save(saved.version, payload));
  expect((await send(saved.version)).status).toBe(409);
  await ok(send(saved.version + 1), 201);
  expect((await read(s.victor)).payload).toBeNull();
  expect((await send(saved.version + 1)).status).toBe(409);
});

it("rechecks the exact lead at send time and rolls back on a role change", async () => {
  const { s } = f.get();
  const unit = await ok(
    s.victor.request("POST", "/api/v1/units", {
      kind: "department",
      name: "Purchasing",
      parentId: null,
    }) as Promise<Res>,
  );
  await ok(
    s.victor.request("POST", `/api/v1/units/${unit.id}/members`, {
      userId: s.victorId,
      role: "lead",
    }) as Promise<Res>,
  );
  const body = {
    kind: "request",
    recipientId: s.victorId,
    subject: "Review the order",
    dueAt: null,
    routing: { unitId: unit.id, unitName: unit.name, role: "lead" },
  };
  const send = (requestId: string) =>
    s.sam.request("POST", "/api/v1/coordination", { ...body, requestId }) as Promise<Res>;
  const sent = randomUUID();
  await ok(send(sent), 201);
  await s.su.query("update app.unit_memberships set role='member' where unit_id=$1 and user_id=$2", [
    unit.id,
    s.victorId,
  ]);
  const unsent = randomUUID();
  expect((await send(unsent)).status).toBe(409);
  expect(
    (await s.su.query("select id from app.coordination_cases where request_id=$1", [unsent])).rows,
  ).toHaveLength(0);
  await ok(send(sent), 201);
});

it("rejects an expired draft without delivering it and allows a new revision", async () => {
  const { s } = f.get();
  const payload = { kind: "request", recipientId: s.victorId, subject: "Review", dueAt: null };
  const save = (version: number) => s.sam.request("POST", path, { version, payload }) as Promise<Res>;
  await ok(save(0));
  await s.su.query(
    "update app.coordination_drafts set expires_at=now()-interval '1 minute' where owner_id=$1",
    [s.samId],
  );
  const draft = RoutingDraft.parse(await ok(s.sam.request("GET", path) as Promise<Res>));
  expect(draft).toEqual({ version: 1, payload: null });
  expect(
    (
      await s.sam.request("POST", "/api/v1/coordination", {
        ...payload,
        requestId: randomUUID(),
        draftVersion: 1,
      })
    ).status,
  ).toBe(409);
  await ok(save(1));
});
