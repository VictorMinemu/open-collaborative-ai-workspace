import { randomUUID } from "node:crypto";
import { AdaptiveList, adaptiveActivationChoices, privateAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { adaptiveFixture, adaptivePath as path, prepareLookup } from "../../testing-adaptive";
import { privateChange } from "../../testing-delegation";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("a signed request with no authorized eligible preview cannot grant optional authority", async () => {
  const f = get(),
    s = await prepareLookup(f),
    active = await s.consent();
  const request = {
    ruleId: s.ruleId,
    revision: active.revision,
    receiptId: randomUUID(),
    commitment: "a".repeat(64),
    reason: "verified_history" as const,
    acknowledgedIncidents: [],
  };
  const proof = await privateChange(
    f.victor,
    await privateAction("adaptive.activate", s.ruleId, active.revision, adaptiveActivationChoices(request)),
  );
  expect((await f.victor.request("POST", `${path}/activate`, request, proof)).status).toBe(409);
  expect((await f.marta.request("POST", `${path}/activate`, request)).status).toBe(403);
  expect(
    (await f.su.query("select id from app.adaptive_activations where rule_id=$1", [s.ruleId])).rowCount,
  ).toBe(0);
  expect((await s.call(await s.next())).code).toBe("approval_required");
  expect(await f.stats()).toBe(0);
}, 120000);

it("requires an independent administrator for both activation steps, even if the owner or a reviewer also becomes an admin", async () => {
  const f = get();
  for (const person of [f.samId, f.martaId])
    await ok(f.victor.request("PATCH", `/api/v1/members/${person}/role`, { role: "admin" }));

  const s = await prepareLookup(f, 19, "b");
  const active = await s.consent();
  const rule = { ruleId: s.ruleId, revision: active.revision };
  const preview = { ...rule, durationDays: 1 };
  const decision = {
    ...rule,
    receiptId: randomUUID(),
    commitment: "a".repeat(64),
    reason: "verified_history" as const,
    acknowledgedIncidents: [],
  };
  for (const person of [f.sam, f.marta]) {
    const report = AdaptiveList.parse(await ok(person.request("GET", `${path}/review/rules`)));
    expect(report.items).toContainEqual(
      expect.objectContaining({ ...rule, state: "learning", operation: "read_record" }),
    );
    expect(JSON.stringify(report)).not.toContain(s.dmId);
    expect.soft((await person.request("POST", `${path}/activate/preview`, preview)).status).toBe(403);
    const proof = await privateChange(
      person,
      await privateAction(
        "adaptive.activate",
        s.ruleId,
        active.revision,
        adaptiveActivationChoices(decision),
      ),
      "yet-another-long-password",
    );
    expect.soft((await person.request("POST", `${path}/activate`, decision, proof)).status).toBe(403);
  }
  expect((await f.victor.request("POST", `${path}/activate/preview`, preview)).status).toBe(409);
  expect(
    (
      await f.su.query(
        "select id from app.adaptive_reviews where rule_id=$1 union all select id from app.adaptive_activations where rule_id=$1",
        [s.ruleId],
      )
    ).rowCount,
  ).toBe(0);
  // Administrative rights give neither the owner a manual vote nor an
  // eligible reviewer visibility into the requester's private history.
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const record = await s.request(event);
  const requestUrl = `/api/v1/approvals/${record.id}`;
  expect(await ok(f.sam.request("GET", requestUrl))).toMatchObject({ viewerCan: [] });
  expect((await decideAs(f, f.sam, record.id, "approved")).status).toBe(403);
  expect((await f.victor.request("GET", requestUrl)).status).toBe(404);
  const disclosed = await ok(f.marta.request("GET", requestUrl));
  expect(disclosed).toMatchObject({
    viewerCan: ["decide"],
    requestedBy: { userId: null, agentId: null },
    view: { type: "adaptive", review: { arguments: { id: 19 } } },
  });
  for (const hidden of [s.agentId, s.dmId, record.card_message_id, event, f.samId])
    expect(JSON.stringify(disclosed)).not.toContain(hidden);
  await ok(decideAs(f, f.marta, record.id, "denied"));
  const history = `${path}/outcomes?ruleId=${s.ruleId}`;
  expect((await f.sam.request("GET", history)).status).toBe(200);
  for (const person of [f.victor, f.marta]) expect((await person.request("GET", history)).status).toBe(404);
  expect(await f.stats("b")).toBe(0);
}, 120000);
