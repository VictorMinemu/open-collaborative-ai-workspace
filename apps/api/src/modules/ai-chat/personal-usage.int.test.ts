import { randomUUID } from "node:crypto";
import { PersonalUsage } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, startSandboxStack } from "../../testing-sandbox";

let f: Awaited<ReturnType<typeof startSandboxStack>>;
const uri = "/api/v1/me/usage?from=2026-03-01&until=2026-04-01";
const secret = randomUUID();
beforeAll(async () => {
  f = await startSandboxStack();
  await f.su.query(
    `insert into app.ai_usage_records(organization_id,requester_user_id,kind,subject_id,backend,provider,model_id,input_tokens,output_tokens,cached_input_tokens,reasoning_tokens,price_ref,cost_micros_usd,created_at)
 values ($1,$2,'digest',$3,'org_key','openai','candidate',15,4,5,1,'fixed-version',1234,'2026-03-01T00:00:00Z'),
 ($1,$2,'digest',uuidv7(),'org_key','openai','candidate',10,5,0,1,null,null,'2026-03-31T23:59:59.999Z'),
 ($1,$2,'digest',uuidv7(),'org_key','openai','outside',99,99,0,1,null,null,'2026-04-01T00:00:00Z')`,
    [f.orgA, f.samId, secret],
  );
  await f.su.query(
    `insert into app.dictation_usage_records(organization_id,user_id,engine,model,audio_ms,metered,created_at)
 values ($1,$2,'self_hosted','whisper',7101,false,'2026-03-12T00:00:00Z')`,
    [f.orgA, f.samId],
  );
}, 180_000);
afterAll(async () => {
  await f?.stop();
});
it("filters only the authenticated payer in the half-open period and never returns source identifiers", async () => {
  const r = PersonalUsage.parse(await ok(f.sam.request("GET", uri)));
  expect(r.total).toMatchObject({
    calls: "0",
    otherRecords: "2",
    inputTokens: "25",
    outputTokens: "9",
    costMicrosUsd: "1234",
    audioMs: "7101",
  });
  expect(r.groups).toHaveLength(3);
  expect(r.groups.map((g) => g.priceRef)).toContain("fixed-version");
  expect(r.groups.map((g) => g.category)).toContain("unknown");
  for (const value of [secret, f.samId, f.orgA, "outside"]) expect(JSON.stringify(r)).not.toContain(value);
  expect((await ok(f.sam.request("GET", uri + "&model=candidate"))).total).toMatchObject({
    audioMs: "0",
    inputTokens: "25",
  });
  for (const who of [f.victor, f.alex, f.eve]) {
    expect((await ok(who.request("GET", uri))).groups).toEqual([]);
    expect((await who.request("GET", uri + "&userId=" + f.samId)).status).toBe(400);
  }
});
it("delivers fresh current daily limits independently of historical filters", async () => {
  const r = PersonalUsage.parse(await ok(f.sam.request("GET", uri + "&activity=private")));
  expect(r.groups).toHaveLength(0);
  expect(r.today.day).toEqual(new Date().toISOString().slice(0, 10));
  expect(r.today.limits.map((b) => b.kind)).toEqual(["org_cost", "org_requests", "plan_requests"]);
});
