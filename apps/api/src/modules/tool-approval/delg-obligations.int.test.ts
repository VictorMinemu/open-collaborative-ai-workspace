import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { ownDelegationBot } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { govern, policyPath } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, ok, requiredId, seedTurn, TOOL } from "../../testing-tool-approvals";

const setup = keysFixture();
let policyId: string;
let personal: Awaited<ReturnType<typeof ownDelegationBot>>;
beforeAll(async () => {
  const f = setup();
  personal = await ownDelegationBot(f, f.sam);
  await f.su.query("update app.mcp_servers set org_enabled=true, personal_allowed=true where id=$1", [
    f.notesId,
  ]);
  await f.su.query(
    "insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name) values ($1,$2,'write_note',$3) on conflict(server_id,name) do nothing",
    [f.orgA, f.notesId, TOOL],
  );
  const path = `/api/v1/agents/${personal.agentId}/connectors/${f.notesId}/approval`;
  await ok(f.sam.request("PUT", path, { tool: TOOL, preference: "ask", version: 0 }));
  policyId = (await govern(f)).id;
}, 120_000);

it("requires the owner's explicit personal ask in addition to every seat, even on an otherwise eligible read or write", async () => {
  const f = setup();
  const turn = await seedTurn(f, { agentId: personal.agentId, conversationId: personal.dmId });
  const args = { note: randomUUID() };
  const id = requiredId(await callFor(f, turn, args));
  for (const voter of [f.marta, f.luis]) expect((await decideAs(f, voter, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("pending");
  expect(await callFor(f, turn, args)).toMatchObject({ kind: "required", approvalId: id, created: false });
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  expect(await callFor(f, turn, args)).toMatchObject({ kind: "grant", approvalId: id });
});

it("does not count the requester as a seat when they decide first and honors a veto from either side", async () => {
  const f = setup();
  for (const veto of ["owner", "reviewer", null] as const) {
    const turn = await seedTurn(f, { agentId: personal.agentId, conversationId: personal.dmId });
    const args = { note: randomUUID() };
    const id = requiredId(await callFor(f, turn, args));
    if (veto === "owner") {
      for (const voter of [f.marta, f.luis])
        expect((await decideAs(f, voter, id, "approved")).status).toBe(200);
      expect((await decideAs(f, f.sam, id, "denied")).status).toBe(200);
    } else {
      expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
      expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
      expect((await approvalRow(f, id)).status).toBe("pending");
      expect(
        (await f.su.query("select user_id from app.approval_votes where approval_id=$1", [id])).rows,
      ).toEqual([{ user_id: f.martaId }]);
      expect((await decideAs(f, f.luis, id, veto ? "denied" : "approved")).status).toBe(200);
    }
    if (veto) {
      expect((await approvalRow(f, id)).status).toBe("denied");
      expect(await callFor(f, turn, args)).toMatchObject({ kind: "refused", reason: "approval_denied" });
      expect((await approvalRow(f, id)).consumed_at).toBeNull();
    } else expect(await callFor(f, turn, args)).toMatchObject({ kind: "grant", approvalId: id });
  }
});

it("accepts a prepared grant only once in its original transaction and only on the reviewed source", async () => {
  const f = setup();
  const turn = await seedTurn(f),
    args = { note: randomUUID() };
  const id = requiredId(await callFor(f, turn, args));
  await decideAs(f, f.marta, id, "approved");
  expect(await callFor(f, turn, args)).toMatchObject({ kind: "required", approvalId: id });
  await decideAs(f, f.luis, id, "approved");
  const db = f.stack.built.core.db;
  const principal = { organizationId: f.orgA, userId: f.samId };
  await db.withTenant(principal, async (tx) => {
    const prepare = (source = f.source) =>
      f.stack.built.toolApprovals.prepareApprovalForCall(tx, {
        turn,
        args,
        tool: TOOL,
        toolCallId: randomUUID(),
        source,
      });
    expect((await prepare({ ...f.source, id: randomUUID() })).outcome.kind).not.toBe("grant");
    const ready = await prepare();
    expect(ready.outcome).toEqual({ kind: "grant", approvalId: id });
    await db.withTenant(principal, async (other) => {
      expect(await ready.consume(other)).toMatchObject({ kind: "refused", reason: "approval_used" });
    });
    expect((await approvalRow(f, id)).consumed_at).toBeNull();
    expect(await ready.consume(tx)).toEqual(ready.outcome);
    expect(await ready.consume(tx)).toMatchObject({ kind: "refused", reason: "approval_used" });
  });
  expect((await approvalRow(f, id)).status).toBe("applied");
});

it("a stored grant cannot survive a changed policy or a changed account selection", async () => {
  const f = setup(),
    turn = await seedTurn(f),
    args = { note: randomUUID() };
  const id = requiredId(await callFor(f, turn, args));
  for (const voter of [f.luis, f.dana]) await decideAs(f, voter, id, "approved");
  expect((await callFor(f, turn, args, { connectionId: randomUUID() })).kind).not.toBe("grant");
  const pendingTurn = await seedTurn(f, { agentId: personal.agentId, conversationId: personal.dmId });
  const pendingArgs = { note: randomUUID() };
  const partial = requiredId(await callFor(f, pendingTurn, pendingArgs));
  expect((await decideAs(f, f.sam, partial, "approved")).status).toBe(200);
  expect((await decideAs(f, f.luis, partial, "approved")).status).toBe(200);
  await ok(
    f.victor.request("PATCH", `${policyPath}/${policyId}`, {
      expectedVersion: 1,
      quorum: {
        version: 1,
        groups: [
          {
            seats: 3,
            selectors: [f.martaId, f.luisId, f.danaId].map((userId) => ({ kind: "user", userId })),
          },
        ],
      },
    }),
  );
  expect((await decideAs(f, f.marta, partial, "approved")).status).not.toBe(200);
  expect((await callFor(f, pendingTurn, pendingArgs)).kind).not.toBe("grant");
  expect((await approvalRow(f, partial)).consumed_at).toBeNull();
  expect((await callFor(f, turn, args)).kind).not.toBe("grant");
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
});
