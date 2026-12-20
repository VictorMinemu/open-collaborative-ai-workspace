import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { govern } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, requiredId, seedTurn, TOOL } from "../../testing-tool-approvals";

const setup = keysFixture();
it("requires the requester under a signed-in floor and independently enforces every seat", async () => {
  const f = setup();
  await govern(f);
  const t = await seedTurn(f),
    args = { note: "fixture" };
  const id = requiredId(await callFor(f, t, args, { floor: "always" }));
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("pending");
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("pending");
  expect((await callFor(f, t, args, { floor: "always" })).kind).toBe("required");
  expect((await decideAs(f, f.luis, id, "approved")).status).toBe(200);
  const { core, toolApprovals } = f.stack.built;
  await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) => {
    const prepared = await toolApprovals.prepareApprovalForCall(tx, {
      turn: t,
      args,
      tool: TOOL,
      floor: "always",
      toolCallId: null,
      source: f.source,
    });
    expect(prepared.outcome.kind).toBe("grant");
  });
  expect((await approvalRow(f, id)).status).toBe("approved");
  expect(await callFor(f, t, args, { floor: "always" })).toMatchObject({ kind: "grant", approvalId: id });
  expect(await callFor(f, t, args, { floor: "always" })).toMatchObject({ kind: "refused" });
});
