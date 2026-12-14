import { randomUUID } from "node:crypto";
import {
  DEFAULT_RESEARCH_LIMITS,
  WEB_PROVIDER_IDS,
  WebEvalLatest,
  WebEvalStartResponse,
  WebResearchSettingsView,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { errorCode, invite } from "../../testing-workzone";
import { handleWebCachePurge } from "./cache-purge";
import { handleWebEval } from "./eval-jobs";
import { type FakeWeb, startFakeWeb, webTestOrigins } from "./testing";

const settings = "/api/v1/web-research/settings",
  check = "/api/v1/web-research/eval";
let stack: TestStack,
  fake: FakeWeb,
  su: pg.Client,
  admin: TestClient,
  member: TestClient,
  organizationId: string;
const get = async () => WebResearchSettingsView.parse((await admin.request("GET", settings)).body);
const latest = async () => WebEvalLatest.parse((await admin.request("GET", `${check}/latest`)).body);
beforeAll(async () => {
  fake = await startFakeWeb();
  stack = await startTestStack({ env: webTestOrigins(fake) });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId } = await setupAdmin(stack, { name: "Ana Admin" }));
  ({ client: member } = await invite(stack, admin, "member@example.test", "Member", "standard"));
});
afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await fake?.close();
});

it("resolves bot.manage before settings and evaluation, even for a valid member", async () => {
  for (const [method, path] of [
    ["GET", settings],
    ["PATCH", settings],
    ["GET", `${check}/latest`],
    ["POST", check],
  ] as const) {
    expect(
      (
        await member.request(
          method,
          path,
          method === "PATCH" ? { version: 1, firstEngine: "searxng" } : undefined,
        )
      ).status,
    ).toBe(403);
  }
});
it("presents the available layers and engines with health, order, and the operator's switches", async () => {
  const view = await get();
  expect(view).toMatchObject({
    version: 1,
    off: false,
    directOff: false,
    botHostedSearch: "off",
    firstEngine: "duckduckgo",
  });
  expect(view.providers.map((p) => p.id)).toEqual(WEB_PROVIDER_IDS);
  expect(view.order.learned).toEqual(view.order.default);
  expect(view.providers.every((p) => p.enabled && p.health.calls === 0)).toBe(true);
});
it("persists the versioned limits and providers, records ids only, rejects stale or impossible updates", async () => {
  const update = (body: unknown) => admin.request("PATCH", settings, body);
  const limits = { ...DEFAULT_RESEARCH_LIMITS, deep: { ...DEFAULT_RESEARCH_LIMITS.deep, reads: 24 } };
  const res = await update({
    version: 1,
    providers: { hackernews: false },
    researchLimits: limits,
    firstEngine: "searxng",
  });
  expect(res.status).toBe(200);
  const view = await get();
  expect(view.version).toBe(2);
  expect(view.firstEngine).toBe("searxng");
  expect(view.providers.find((p) => p.id === "hackernews")?.state).toBe("off");
  expect(view.research.limits).toEqual(limits);
  const conflict = await update({ version: 1, firstEngine: "duckduckgo" });
  expect(conflict.status).toBe(409);
  expect(errorCode(conflict)).toBe("version_conflict");
  const last = await update({
    version: 2,
    providers: Object.fromEntries(WEB_PROVIDER_IDS.map((id) => [id, false])),
  });
  expect(last.status).toBe(422);
  expect(errorCode(last)).toBe("last_provider");
  const refused = await update({
    version: 2,
    researchLimits: { ...limits, deep: { ...limits.deep, reads: 41 } },
  });
  expect(refused.status).toBe(422);
  expect(errorCode(refused)).toBe("limit_above_max");
  const rows = await su.query(
    "select metadata from app.audit_events where action='web_research.settings_update'",
  );
  expect(rows.rows.map((r) => r.metadata)).toEqual([
    { providers: ["hackernews"], changed: ["providers", "firstEngine", "researchLimits"] },
  ]);
});
it("runs a Spanish check only on demand, with a single active run and an ids-only job, and no rediscovered URL in the result", async () => {
  expect((await latest()).state).toBe("never");
  const start = await admin.request("POST", check);
  const { runId } = WebEvalStartResponse.parse(start.body);
  const data = { organizationId, runId };
  const duplicate = await admin.request("POST", check);
  expect(duplicate.status).toBe(409);
  expect(errorCode(duplicate)).toBe("eval_running");
  const jobs = await su.query("select data from pgboss.job where name='web.eval'");
  expect(jobs.rows).toEqual([{ data }]);
  expect(await latest()).toMatchObject({ state: "running", total: 50, done: 0, startedBy: "Ana Admin" });
  const before = fake.requests.length;
  await handleWebEval(stack.built.core, { ...data, organizationId: randomUUID() });
  expect(fake.requests.length).toBe(before);
  await handleWebEval(stack.built.core, data);
  const result = await latest();
  expect(result).toMatchObject({ state: "done", total: 50, done: 50, startedBy: "Ana Admin" });
  expect(Object.keys(result.byKind ?? {})).toHaveLength(6);
  expect(Object.keys(result.byProvider ?? {}).length).toBeGreaterThan(2);
  expect(fake.requests.length).toBeGreaterThan(before);
  expect(fake.requests.some((r) => r.path.includes("nominatim"))).toBe(false);
  expect(JSON.stringify(result)).not.toContain("http");
  const count = fake.requests.length;
  await handleWebEval(stack.built.core, data);
  expect(fake.requests.length).toBe(count);
  expect(
    (await su.query("select metadata from app.audit_events where action='web_research.eval_start'")).rows,
  ).toEqual([{ metadata: { runId } }]);
});
it("purges expired pages but leaves current rows in place", async () => {
  await su.query(
    "insert into app.web_page_cache (organization_id,url_hash,final_url,host,title,text,content_type,outcome,expires_at) select $1,repeat(a::text,64),'https://example.org','example.org','Test','text','text/plain','read',now()+interval '1 day'*(a-1) from generate_series(1,2) a",
    [organizationId],
  );
  expect(await handleWebCachePurge(stack.built.core)).toBe(1);
  expect(await handleWebCachePurge(stack.built.core)).toBe(0);
  expect((await su.query("select count(*)::int n from app.web_page_cache")).rows).toEqual([{ n: 1 }]);
});
