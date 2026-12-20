import { AdaptiveList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("keeps an unresolved manual approval and execution out of the settled count", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  const status = async () => {
    const rows = AdaptiveList.parse(await ok(f.sam.request("GET", adaptivePath)));
    return rows.items.find((r) => r.ruleId === s.ruleId);
  };
  expect(await status()).toMatchObject({
    state: "learning",
    evidence: { reason: "insufficient_cases", cases: 0 },
  });
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  expect(await status()).toMatchObject({ evidence: { reason: "unresolved", cases: 0 } });
  const request = await s.request(event);
  await ok(decideAs(f, f.luis, request.id, "approved"));
  expect(await status()).toMatchObject({ evidence: { reason: "unresolved", cases: 0 } });
  expect((await s.call(await s.returned(request.card_message_id))).status).toBe(200);
  expect(await status()).toMatchObject({
    state: "learning",
    evidence: { reason: "insufficient_cases", cases: 1, lowerBound: null },
  });
  expect(await f.stats()).toBe(1);
}, 120000);
