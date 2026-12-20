import { randomUUID } from "node:crypto";
import {
  DelegationMandate,
  DelegationMandates,
  delegationConfirmationChoices,
  privateAction,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { grantDelegation, ownDelegationBot, privateChange } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { resolveDelegatedAuthority } from "../organization";

const setup = keysFixture();
const route = "/api/v1/delegations";
const later = () => new Date(Date.now() + 86_400_000).toISOString();
const list = async (c: TestClient, admin = false) =>
  DelegationMandates.parse((await c.request("GET", route + (admin ? "/review" : ""))).body).items;
const review = async (m: DelegationMandate) =>
  privateChange(
    setup().victor,
    await privateAction("delegation.confirm", m.id, m.revision, delegationConfirmationChoices(m)),
  );
const count = async () =>
  Number((await setup().su.query("select count(*) n from app.permission_rules")).rows[0].n);

it("lets an owner request a named pair before grants and isolates the administrator's exact scope", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.marta);
  const selection = { operation: "create" as const, unitId: f.salesEast };
  const request = { agentId, selection, fields: ["name", "description"], expiresAt: later() };
  const before = await count();
  expect((await f.victor.request("POST", route, request)).status).toBe(404);
  expect((await f.marta.request("POST", route, { ...request, requesterId: f.samId })).status).toBe(400);
  expect((await f.marta.request("POST", route, { ...request, agentId: f.keeperId })).status).toBe(404);
  expect(
    (
      await f.marta.request("POST", route, {
        ...request,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      })
    ).status,
  ).toBe(400);
  const response = await f.marta.request("POST", route, request);
  expect(response.status).toBe(200);
  const row = DelegationMandate.parse(response.body);
  expect(row).toMatchObject({
    selection,
    fields: request.fields,
    requester: { id: f.martaId },
    actor: { id: agentId },
    status: "requested",
    permissions: [],
    permissionsReady: false,
  });
  expect((await f.marta.request("POST", route, request)).status).toBe(409);
  expect(await list(f.victor)).toEqual([]);
  expect(await list(f.sam)).toEqual([]);
  expect((await f.marta.request("GET", `${route}/review`)).status).toBe(403);
  const [submitted] = await list(f.victor, true);
  if (!submitted) throw new Error("Missing submitted pair");
  expect(submitted.permissions.map((r) => r.permission)).toContain("bot.manage_unit");
  expect(submitted.permissions.filter((r) => r.state === "missing").length).toBeGreaterThan(0);
  expect(
    (
      await f.victor.request("POST", `${route}/${row.id}/confirm`, {
        revision: row.revision,
        commitment: submitted.commitment,
      })
    ).status,
  ).toBe(409);
  expect(await count()).toBe(before);
  const installed = await grantDelegation(f, f.martaId, agentId, f.salesEast);
  const [current] = await list(f.victor, true);
  if (!current) throw new Error("Missing current review");
  expect(current.permissionsReady).toBe(true);
  expect(current.commitment).not.toBe(submitted.commitment);
  const path = `${route}/${row.id}/confirm`;
  const body = { revision: row.revision, commitment: current.commitment };
  expect((await f.victor.request("POST", path, body)).status).toBe(403);
  expect((await f.marta.request("POST", path, body)).status).toBe(403);
  expect((await f.victor.request("POST", path, body, await review(submitted))).status).toBe(403);
  const proof = await review(current);
  const first = await f.victor.request("POST", path, body, proof);
  expect(first.status).toBe(200);
  const live = DelegationMandate.parse(first.body);
  expect(live.status).toBe("active");
  expect((await f.victor.request("POST", path, body, proof)).status).toBe(409);
  expect(await count()).toBe(before + installed.length);
  const allowed = async () =>
    f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: f.martaId }, (tx) =>
      resolveDelegatedAuthority(tx, { requesterId: f.martaId, agentId, mandateId: row.id, selection }),
    );
  expect((await allowed()).allowed).toBe(true);
  expect((await f.eve.request("POST", `${route}/${row.id}/revoke`, { revision: live.revision })).status).toBe(
    404,
  );
  expect(
    (await f.marta.request("POST", `${route}/${row.id}/revoke`, { revision: live.revision })).status,
  ).toBe(200);
  expect((await allowed()).allowed).toBe(false);
  expect(await count()).toBe(before + installed.length);
});
it("requires the administrator's own separate decision and fences a rule withdrawn after it", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.victor);
  const installed = await grantDelegation(f, f.victorId, agentId, null);
  const request = {
    agentId,
    selection: { operation: "create", unitId: null },
    fields: ["name"],
    expiresAt: later(),
  };
  const own = DelegationMandate.parse((await f.victor.request("POST", route, request)).body);
  expect(own.status).toBe("requested");
  const current = (await list(f.victor, true)).find((m) => m.id === own.id);
  if (!current) throw new Error("Missing administrator review");
  const path = `${route}/${own.id}/confirm`,
    body = { revision: own.revision, commitment: current.commitment };
  const a = await review(current),
    b = await review(current);
  expect(
    (await Promise.all([a, b].map((x) => f.victor.request("POST", path, body, x))))
      .map((x) => x.status)
      .sort(),
  ).toEqual([200, 409]);
  const rule = installed.find((r) => r.subjectKind === "agent");
  if (!rule) throw new Error("No actor grant");
  expect((await f.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`)).status).toBe(200);
  expect((await list(f.victor)).find((m) => m.id === own.id)?.status).toBe("revoked");
});
it("supports a deliberate decline without an authority increase or a protected challenge", async () => {
  const f = setup(),
    { agentId } = await ownDelegationBot(f, f.sam);
  const request = {
    agentId,
    selection: { operation: "create", unitId: f.sales },
    fields: ["name"],
    expiresAt: later(),
  };
  const own = DelegationMandate.parse((await f.sam.request("POST", route, request)).body);
  expect(
    (await f.victor.request("POST", `${route}/${randomUUID()}/decline`, { revision: own.revision })).status,
  ).toBe(404);
  expect(
    (await f.victor.request("POST", `${route}/${own.id}/decline`, { revision: own.revision })).status,
  ).toBe(200);
  expect((await list(f.sam)).find((m) => m.id === own.id)?.status).toBe("declined");
});
