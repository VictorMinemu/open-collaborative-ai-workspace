import { randomUUID } from "node:crypto";
import { ApprovalDetail } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { govern } from "../../testing-quorum";
import { approvalRow, callFor, decideAs, ok, requiredId, SAFE, seedTurn } from "../../testing-tool-approvals";
import { paymentSchema } from "./quorum-policy";

const setup = keysFixture();
it("projects only live counts, own choice and the registered amount, with no arguments or voter identities", async () => {
  const f = setup(),
    tool = `${SAFE}__submit_payment`;
  await govern(f, { tool, amount: paymentSchema });
  const turn = await seedTurn(f),
    recipientId = randomUUID();
  const id = requiredId(
    await callFor(f, turn, { currency: "USD", amountMinor: 123, recipientId }, { tool, floor: "always" }),
  );
  const path = `/api/v1/approvals/${id}`;
  const detail = async (client: typeof f.sam) => ApprovalDetail.parse(await ok(client.request("GET", path)));
  for (const client of [f.victor, f.eve]) expect((await client.request("GET", path)).status).toBe(404);
  const before = await detail(f.marta);
  expect(before.quorum).toMatchObject({
    required: 3,
    completed: 0,
    canDecide: true,
    amount: { amountMinor: 123, currency: "USD" },
  });
  expect(before.quorum?.requesterConfirmation).toBeUndefined();
  expect(JSON.stringify(before)).not.toContain(recipientId);
  const card = await ok(f.sam.request("GET", `/api/v1/cards/${(await approvalRow(f, id)).card_message_id}`));
  for (const value of [recipientId, "amountMinor", "payment-usd", f.luisId, f.martaId])
    expect(JSON.stringify(card)).not.toContain(value);
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  const voted = await detail(f.marta);
  expect(voted.quorum).toMatchObject({ completed: 1, canDecide: false, ownDecision: "approved" });
  expect(voted.viewerCan).toEqual([]);
  expect(voted.actionHash).toBe(before.actionHash);
  const owner = await detail(f.sam);
  expect(owner.quorum?.requesterConfirmation).toEqual({ confirmed: false, canConfirm: true });
  expect(owner.reusableScopes).toBeUndefined();
  expect(JSON.stringify(await detail(f.luis))).not.toContain(f.martaId);
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  expect((await detail(f.luis)).quorum?.completed).toBe(1);
});
