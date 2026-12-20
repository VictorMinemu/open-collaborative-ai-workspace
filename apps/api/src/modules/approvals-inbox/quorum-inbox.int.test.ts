import { InboxList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { govern } from "../../testing-quorum";
import { callFor, decideAs, ok, requiredId, seedTurn } from "../../testing-tool-approvals";

const setup = keysFixture();
it("lists only outstanding votes and returns a neutral item across the private DM boundary", async () => {
  const f = setup();
  await govern(f);
  const t = await seedTurn(f),
    id = requiredId(await callFor(f, t, { text: "synthetic-untold" }, { floor: "always" }));
  const item = async (client: typeof f.sam) => {
    const result = InboxList.parse(await ok(client.request("GET", "/api/v1/approvals-inbox")));
    const row = result.items.find((r) => r.type === "approval" && r.approval.id === id);
    return row?.type === "approval" ? row : null;
  };
  expect(await item(f.victor)).toBeNull();
  expect(await item(f.eve)).toBeNull();
  const owner = await item(f.sam);
  expect(owner?.approval.quorum?.requesterConfirmation).toBeDefined();
  expect(owner?.pointer).not.toBeNull();
  const hidden = await item(f.marta);
  expect(hidden?.pointer).toBeNull();
  expect(hidden?.approval.quorum).toBeUndefined();
  for (const value of [
    "synthetic-untold",
    f.dm,
    t.messageId,
    "Keeper",
    "Sam Lee",
    f.danaId,
    "amountMinor",
    f.keeperId,
    f.samId,
  ])
    expect(JSON.stringify(hidden)).not.toContain(value);
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect(await item(f.marta)).toBeNull();
  expect((await item(f.sam))?.approval.quorum?.completed).toBe(1);
  expect((await decideAs(f, f.luis, id, "denied")).status).toBe(200);
  expect(await item(f.sam)).toBeNull();
});
