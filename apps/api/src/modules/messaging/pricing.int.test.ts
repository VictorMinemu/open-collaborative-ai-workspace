import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, boundedModel, incoming, publicScope, testTariff, withOperation } from "./testing";

const fixture = boundedModel();
const model = { backend: "org_key", provider: "openai-compatible", modelId: "bounded-v1" };
fixture.env.OCW_MESSAGING_TARIFFS = JSON.stringify([{ ...testTariff, model }]);
it("uses only an eligible organization provider, with zero model retries, pinned revision and exact maximum", async () => {
  const s = fixture.get();
  const configured = await s.admin.client.request("POST", "/api/v1/model-providers", {
    provider: model.provider,
    baseUrl: fixture.env.OCW_AI_MOCK_BASE_URL,
    apiKey: "local-bounded-fixture-only",
    allowedModels: [model.modelId],
  });
  expect([200, 201]).toContain(configured.status);
  const { lease } = await automated(s, { ...publicScope, model });
  await acceptDirectBatch(s.core, lease, [incoming("Tickets")]);
  await withOperation(s, lease.linkId, async (generate) => {
    expect((await generate()).body?.state).toBe("queued");
  });
  expect(fixture.calls).toHaveLength(1);
  expect(JSON.parse(fixture.calls[0] ?? "{}").model).toBe(model.modelId);
  expect(
    (await s.su.query("select maximum,state from app.messaging_generations where link_id=$1", [lease.linkId]))
      .rows,
  ).toEqual([{ maximum: "76", state: "settled" }]);
});

it("does not send the approved transcript to a reconfigured provider endpoint after a claim", async () => {
  const s = fixture.get();
  const configured = await s.admin.client.request("POST", "/api/v1/model-providers", {
    provider: model.provider,
    baseUrl: fixture.env.OCW_AI_MOCK_BASE_URL,
    apiKey: "local-bounded-fixture-only",
    allowedModels: [model.modelId],
  });
  expect([200, 201]).toContain(configured.status);
  const { lease } = await automated(s, { ...publicScope, model });
  await acceptDirectBatch(s.core, lease, [incoming("Tickets")]);
  const count = fixture.calls.length;
  await withOperation(s, lease.linkId, async (generate) => {
    await s.su.query(
      "update app.model_providers set base_url=base_url||'/another' where provider='openai-compatible' and organization_id=$1",
      [s.org],
    );
    expect((await generate()).body?.state).toBe("stopped");
  });
  expect(fixture.calls.length).toBe(count);
  const result = await s.su.query(
    "select count(*)::int as attempts from app.messaging_generations where link_id=$1 and attempted_at is not null",
    [lease.linkId],
  );
  expect(result.rows[0].attempts).toBe(0);
});
