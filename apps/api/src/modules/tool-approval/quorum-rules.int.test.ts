import { randomUUID } from "node:crypto";
import { ToolApprovalPolicyPage } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok, SAFE, TOOL } from "../../testing-tool-approvals";
import { paymentSchema } from "./quorum-policy";

const setup = keysFixture(),
  path = "/api/v1/tool-approval-policies";
it("saves a 2-of-3, adds an independent unit obligation and serializes version changes", async () => {
  const f = setup();
  const group = {
    seats: 2,
    selectors: [f.martaId, f.luisId, f.danaId].map((userId) => ({ kind: "user", userId })),
  };
  const body = {
    scopeUnitId: null,
    toolPattern: TOOL,
    mode: "always",
    approverKind: "requester",
    quorum: { version: 1, groups: [group] },
  };
  expect((await f.sam.request("POST", path, body)).status).toBe(403);
  const row = await ok(f.victor.request("POST", path, body), 201);
  expect(row.quorum).toEqual(body.quorum);
  const forUnit = {
    ...body,
    scopeUnitId: f.sales,
    quorum: { version: 1, groups: [{ seats: 1, selectors: [{ kind: "unit_lead", unitId: f.sales }] }] },
  };
  await ok(f.marta.request("POST", path, forUnit), 201);
  const page = ToolApprovalPolicyPage.parse(await ok(f.marta.request("GET", `${path}?scope=${f.sales}`)));
  expect(page.inherited.find((p) => p.id === row.id)?.quorum).toEqual(body.quorum);
  const results = await Promise.all(
    [2, 3].map((seats) =>
      f.victor.request("PATCH", `${path}/${row.id}`, {
        expectedVersion: 1,
        quorum: { version: 1, groups: [{ ...group, seats }] },
      }),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(
    (await f.eve.request("PATCH", `${path}/${row.id}`, { expectedVersion: 2, quorum: null })).status,
  ).toBe(404);
  const { rows } = await f.su.query(
    "select revision from app.approval_policy_revisions where policy_id=$1 order by revision",
    [row.id],
  );
  expect(rows.map((r) => r.revision)).toEqual([1, 2]);
});
it("refuses bots, outsiders, unrelated roles and impossible assignments", async () => {
  const f = setup();
  for (const selector of [
    { kind: "user", userId: f.keeperId },
    { kind: "user", userId: f.eveId },
    { kind: "unit_lead", unitId: f.marketing },
    { kind: "org_role", role: "developer" },
    { kind: "user", userId: randomUUID() },
  ]) {
    const body = {
      scopeUnitId: f.sales,
      toolPattern: "ocw_http_request",
      mode: "always",
      approverKind: "requester",
      quorum: { version: 1, groups: [{ seats: 1, selectors: [selector] }] },
    };
    expect((await f.marta.request("POST", path, body)).status).toBe(400);
  }
  const group = { seats: 1, selectors: [{ kind: "org_role", role: "admin" }] };
  expect(
    (
      await f.victor.request("POST", path, {
        scopeUnitId: null,
        toolPattern: "ocw_http_request",
        mode: "always",
        approverKind: "requester",
        quorum: { version: 1, groups: [group, group] },
      })
    ).status,
  ).toBe(400);
});
it("publishes an exact descriptor only for the approved connector schema", async () => {
  const f = setup();
  const groups = [{ seats: 1, selectors: [{ kind: "org_role", role: "admin" }] }];
  const tool = `${SAFE}__submit_payment`;
  const body = {
    scopeUnitId: null,
    toolPattern: tool,
    mode: "always",
    approverKind: "requester",
    quorum: {
      version: 1,
      groups,
      amount: { descriptorId: "payment-usd-v1", tiers: [{ atLeastMinor: 100, groups }] },
    },
  };
  expect((await f.victor.request("POST", path, body)).status).toBe(400);
  await f.su.query(
    "insert into app.mcp_server_tools (server_id,organization_id,name,openclaw_name,input_schema) values ($1,$2,'submit_payment',$3,$4)",
    [f.notesId, f.orgA, tool, paymentSchema],
  );
  const page = ToolApprovalPolicyPage.parse(await ok(f.victor.request("GET", `${path}?scope=org`)));
  expect(page.amountDescriptors?.[0]).toMatchObject({
    operation: "submit_payment",
    serverId: f.notesId,
    currency: "USD",
  });
  await ok(f.victor.request("POST", path, body), 201);
});
