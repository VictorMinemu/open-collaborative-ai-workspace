import { GROWTH_POOL_MODEL, type GrowthSettingsUpdate, MemoryGrowthSettings } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { serverChatgptAccessToken } from "../account-pool";
import { dispatchGrowth } from "./dispatch";
import { reviewRecipe } from "./review-request";

/**
 * ADR-0115: memory growth on the organization's subscription account pool. Real PostgreSQL + Redis, the fake Sign in
 * with ChatGPT issuer (server-held `server_chatgpt` accounts) and the fake OpenAI upstream (never a real provider).
 * Sam is Skills Co's admin (signs pool accounts in), Ana owns Nova, Leo administers another organization.
 */

const LUNA = "gpt-5.6-luna";
// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let s: GrowthWorld;
const url = () => `/api/v1/me/agents/${s.nova}/memory-review`;
const settings = async () => MemoryGrowthSettings.parse(await ok(s.ana.request("GET", url())));
const base: Omit<GrowthSettingsUpdate, "expectedVersion" | "policyId"> = {
  enabled: true,
  model: GROWTH_POOL_MODEL,
  memory: true,
  style: false,
  patterns: false,
  skills: false,
  completions: false,
  sharedScopeId: null,
  timeZone: "UTC",
  allowMetered: false,
};
const hasPool = (models: MemoryGrowthSettings["models"]) => models.some((m) => m.backend === "pool");

/** An admin signs a ChatGPT account in for their organization's pool through the server; its pool account id. */
async function signIn(admin: TestClient, label: string): Promise<string> {
  const started = await ok(admin.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins", {}));
  const res = await fetch(started.authorizeUrl as string, { redirect: "manual" });
  const account = await ok(
    admin.request("POST", "/api/v1/account-pool/chatgpt/server-sign-ins/complete", {
      flowId: started.flowId,
      redirectUrl: res.headers.get("location") ?? "",
      label,
    }),
  );
  return account.id as string;
}

beforeAll(async () => {
  s = await startGrowthWorld({ pool: true });
}, 180_000);
afterAll(async () => {
  await s?.stop();
});

it("offers no pool choice and refuses it while the organization has no usable pool account", async () => {
  const initial = await settings();
  expect(hasPool(initial.models)).toBe(false);
  const refused = await s.ana.request("PATCH", url(), {
    ...base,
    expectedVersion: 0,
    policyId: initial.policyId,
  });
  expect(refused.status).toBe(403);
  // Another organization's pool account is never offered here.
  await signIn(s.leo, "Other pool");
  expect(hasPool((await settings()).models)).toBe(false);
}, 60_000);

it("enrolls on the pool without metered consent and runs on the pool account, billed as pool_chatgpt", async () => {
  const before = await settings();
  const poolA = await signIn(s.sam, "Pool A");
  const offered = await settings();
  expect(offered.models).toContainEqual(GROWTH_POOL_MODEL);
  // The pool's availability is part of the consent receipt's policy.
  expect(offered.policyId).not.toBe(before.policyId);
  // A stale receipt is refused; the current one enrolls with allowMetered false.
  const stale = await s.ana.request("PATCH", url(), {
    ...base,
    expectedVersion: 0,
    policyId: before.policyId,
  });
  expect(stale.status).toBe(409);
  const enrolled = MemoryGrowthSettings.parse(
    await ok(s.ana.request("PATCH", url(), { ...base, expectedVersion: 0, policyId: offered.policyId })),
  );
  expect(enrolled).toMatchObject({
    enabled: true,
    model: GROWTH_POOL_MODEL,
    allowMetered: false,
    reason: null,
  });
  const receipt = await s.su.query(
    "select metadata from app.audit_events where action='memory_growth.enrolled' and agent_id=$1 order by occurred_at desc limit 1",
    [s.nova],
  );
  expect(receipt.rows[0]?.metadata).toMatchObject({ revision: 1, policyId: offered.policyId });

  const { night, deps } = growthContext(s);
  await s.post("Lead project updates with the next step");
  const run = await night();
  const count = s.requests("private").length;
  const out = await dispatchGrowth(deps, run, reviewRecipe("private"));
  expect(out).toMatchObject({ ok: true });
  const calls = s.requests("private").slice(count);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.kind).toBe("responses");
  expect(calls[0]?.body?.model).toBe(LUNA);
  // The plan route rejects max_output_tokens: the byte cap bounds the answer instead.
  expect(calls[0]?.body?.max_output_tokens).toBeUndefined();
  const token = await serverChatgptAccessToken(s.stack.built.core, {
    organizationId: s.orgA,
    accountId: poolA,
  });
  expect(calls[0]?.headers.authorization).toBe(`Bearer ${token}`);

  const step = (
    await s.su.query(
      "select id,state,pool_account_id,pool_model_id,model from app.memory_growth_steps where run_id=$1",
      [run.id],
    )
  ).rows as Json[];
  expect(step).toEqual([
    expect.objectContaining({
      state: "completed",
      pool_account_id: poolA,
      pool_model_id: LUNA,
      model: GROWTH_POOL_MODEL,
    }),
  ]);
  const usage = (
    await s.su.query("select * from app.ai_usage_records where kind='memory_review' and subject_id=$1", [
      step[0]?.id,
    ])
  ).rows as Json[];
  expect(usage).toHaveLength(1);
  expect(usage[0]).toMatchObject({
    requester_user_id: s.anaId,
    backend: "pool_chatgpt",
    provider: "openai",
    model_id: LUNA,
    pool_account_id: poolA,
    cost_micros_usd: null,
  });
  expect(Number(usage[0]?.input_tokens)).toBeGreaterThan(0);
  // A subscription call is no person's quota and no organization-key spend.
  const daily = await s.su.query("select * from app.ai_usage_daily where user_id=$1", [s.anaId]);
  expect(daily.rows).toHaveLength(0);

  // Losing the pool makes the enrolled choice unavailable (never a substitute model).
  await s.su.query("update app.account_pool_accounts set enabled=false where id=$1", [poolA]);
  const lost = await settings();
  expect(hasPool(lost.models)).toBe(false);
  expect(lost).toMatchObject({ enabled: false, state: "unavailable", reason: "model_unavailable" });
  const next = await night();
  const refused = await dispatchGrowth(deps, next, reviewRecipe("private"));
  expect(refused).toMatchObject({ ok: false });
  expect(s.requests("private").length).toBe(count + 1);
}, 90_000);
