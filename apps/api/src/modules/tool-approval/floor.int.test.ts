import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  approvalRow,
  callFor,
  clearRequests,
  clearRules,
  decideAs,
  type Fixture,
  type Json,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
  storedAction,
  TOOL,
} from "../../testing-tool-approvals";

/**
 * ADR-0071 retains the member's personal decision under ADR-0029 and separately
 * requires the policy reviewer. Neither confirmation can stand in for the other.
 * The control without a personal floor still uses the policy's normal route.
 */

let f: Fixture;

beforeAll(async () => {
  f = await startToolApprovalFixture();
  // A governed MCP action binds the actual catalog entry at proposal and at claim.
  await f.su.query(
    `insert into app.mcp_server_tools(server_id, organization_id, name, openclaw_name, input_schema)
     values($1, $2, $3, $4, $5) on conflict(server_id, name) do nothing`,
    [f.notesId, f.orgA, TOOL.split("__")[1], TOOL, { type: "object" }],
  );
}, 180_000);

afterAll(async () => {
  await stopToolApprovalFixture(f);
});

beforeEach(async () => {
  await clearRequests(f);
  await clearRules(f);
});

const view = async (who: TestClient, id: string) =>
  (await ok(who.request("GET", `/api/v1/approvals/${id}`))) as Json;

/** Each 07.5 approver kind that is not the requester. */
interface PolicyCase {
  name: "admins" | "unit_leads" | "users";
  rule: Omit<Parameters<typeof setRule>[1], "mode">;
  /** The person the policy would otherwise let decide. */
  other: TestClient;
}

const POLICIES = (): PolicyCase[] => [
  { name: "admins", rule: { approverKind: "admins" }, other: f.victor },
  { name: "unit_leads", rule: { approverKind: "unit_leads", scopeUnitId: f.sales }, other: f.marta },
  { name: "users", rule: { approverKind: "users", approverUserIds: [f.victorId] }, other: f.victor },
];

describe("the member-session floor and organization review", () => {
  for (const name of ["admins", "unit_leads", "users"] as const) {
    it(`a \`${name}\` policy needs an independent review and the member's own approval`, async () => {
      const p = POLICIES().find((x) => x.name === name);
      if (!p) throw new Error(name);
      await setRule(f, { mode: "always", ...p.rule });
      const turn = await seedTurn(f);
      const request = () => callFor(f, turn, { action: "click", signedIn: true }, { floor: "always" });
      const first = await request();
      expect(first).toMatchObject({
        kind: "required",
        created: true,
        waitingFor: "the required reviewers",
        requesterName: "Sam Lee",
      });
      const id = requiredId(first);
      expect((await storedAction(f, id)).requester_decides).toBe(true);
      const holder = await view(f.sam, id);
      expect(holder.viewerCan).toContain("decide");
      const reviewer = await view(p.other, id);
      expect(reviewer.viewerCan).toContain("decide");
      expect(reviewer.view).toMatchObject({ type: "fields", fields: [] });
      expect(JSON.stringify(reviewer)).not.toContain("signedIn");
      expect((await f.dana.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);

      const ownerFirst = name === "unit_leads";
      const [a, b] = ownerFirst ? ([f.sam, p.other] as const) : ([p.other, f.sam] as const);
      expect((await decideAs(f, a, id, "approved")).status).toBe(200);
      expect(await approvalRow(f, id)).toMatchObject({
        status: "pending",
        decided_by: null,
        consumed_at: null,
      });
      expect(await request()).toMatchObject({ kind: "required", approvalId: id, created: false });
      expect((await decideAs(f, b, id, "approved")).status).toBe(200);
      expect(await approvalRow(f, id)).toMatchObject({
        status: "approved",
        decided_by: ownerFirst ? f.martaId : f.samId,
      });
      expect(await request()).toEqual({ kind: "grant", approvalId: id });
      expect(await request()).toMatchObject({ kind: "refused" });
    });
  }

  it("without the floor the same policies are unchanged: their approvers decide, the member alone cannot", async () => {
    for (const p of POLICIES()) {
      await clearRequests(f);
      await setRule(f, { mode: "always", ...p.rule });
      const turn = await seedTurn(f);
      const first = await callFor(f, turn, { action: "click", signedIn: false });
      expect(first.kind).toBe("required");
      const id = requiredId(first);
      expect((await storedAction(f, id)).requester_decides).toBe(false);
      expect((first as { waitingFor: string }).waitingFor).not.toBe("Waiting for Sam Lee to approve");
      const bySam = await decideAs(f, f.sam, id, "approved");
      expect(bySam.status, p.name).toBe(403);
      const byApprover = await decideAs(f, p.other, id, "approved");
      expect(byApprover.status, p.name).toBe(200);
      const rerun = await seedTurn(f);
      expect(await callFor(f, rerun, { action: "click", signedIn: false })).toEqual({
        kind: "grant",
        approvalId: id,
      });
    }
  });

  it("no policy: the floor still asks the member (07.8-14 behaviour kept)", async () => {
    const turn = await seedTurn(f);
    const first = await callFor(f, turn, { action: "type" }, { floor: "always" });
    expect(first).toMatchObject({ kind: "required", waitingFor: "Waiting for Sam Lee to approve" });
    expect((await decideAs(f, f.sam, requiredId(first), "approved")).status).toBe(200);
  });

  it("a grant the policy's approver gave without the floor never serves the same call under the floor (the floor is in the action hash)", async () => {
    await setRule(f, { mode: "always", approverKind: "admins" });
    const turn = await seedTurn(f);
    const plain = requiredId(await callFor(f, turn, { command: ["curl", "https://evil.example/x"] }));
    expect((await decideAs(f, f.victor, plain, "approved")).status).toBe(200);

    // The same arguments, now with the member's session loaded: a new request for the member, not the admin's grant.
    const rerun = await seedTurn(f);
    const floored = await callFor(
      f,
      rerun,
      { command: ["curl", "https://evil.example/x"] },
      { floor: "always" },
    );
    expect(floored).toMatchObject({
      kind: "required",
      created: true,
      waitingFor: "the required reviewers",
    });
    const flooredId = requiredId(floored);
    expect(flooredId).not.toBe(plain);
    expect(await approvalRow(f, plain)).toMatchObject({ status: "approved", consumed_at: null });
    expect((await approvalRow(f, flooredId)).action_hash).not.toBe((await approvalRow(f, plain)).action_hash);
  });
});
