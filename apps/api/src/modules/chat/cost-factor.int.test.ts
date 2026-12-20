import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { catalogFactors, orgCostMedians } from "./cost-factor";

let s: BotChatStack;
const base = "openai/gpt-5",
  ref = "openai/gpt-5-mini";
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
it("only recent metered usage in this organization changes a factor, caches aggregates only", async () => {
  const seed = async (org: string, user: string, model: string, n: number, cost: number, days = 1) => {
    await s.su.query(
      `insert into app.ai_usage_records(organization_id,requester_user_id,subject_id,conversation_id,kind,backend,provider,model_id,input_tokens,output_tokens,cost_micros_usd,created_at)
 select $1,$2,gen_random_uuid(),gen_random_uuid(),'agent_turn','org_key','openai',$3,100,25,$4,now()-make_interval(days=>$5) from generate_series(1,$6)`,
      [org, user, model, cost, days, n],
    );
  };
  await seed(s.orgA, s.samId, "gpt-5", 20, 100);
  await seed(s.orgA, s.samId, "gpt-5-mini", 19, 33);
  await seed(s.orgA, s.samId, "gpt-5-mini", 30, 800, 31);
  await seed(s.orgB, s.eveId, "gpt-5-mini", 40, 900);
  const cache = `ocw:cost-factor:${s.orgA}`;
  const read = () => s.core.db.withTenant({ organizationId: s.orgA }, (tx) => orgCostMedians(s.core, tx));
  const first = await read();
  expect(first.counts[ref]).toBe(19);
  expect(catalogFactors(first, base, ref)).toEqual({ basis: "prices", value: 0.2 });
  expect(catalogFactors(first, base, "unknown/model")).toBeNull();
  expect(await s.core.bus.pub.ttl(cache)).toBeGreaterThan(580);
  const raw = await s.core.bus.pub.get(cache);
  expect(JSON.parse(raw ?? "null")).toEqual({
    medians: { [base]: 100, [ref]: 33 },
    counts: { [base]: 20, [ref]: 19 },
  });
  await seed(s.orgA, s.samId, "gpt-5-mini", 1, 99999);
  await s.core.bus.pub.del(cache);
  const latest = await read();
  expect(catalogFactors(latest, base, ref)).toEqual({ basis: "usage", value: 0.3 });
  expect(catalogFactors(latest, base, base)).toEqual({ basis: "usage", value: 1 });
});
