import { randomUUID } from "node:crypto";
import {
  EventTypes,
  type InvocationEvidence,
  MeResponse,
  WorkSessionDetail,
  WorkSessionUsage,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TestClient } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { moveToNewOrganization } from "../../testing-dictation";
import { attachUsageDevice, startUsageWorkspace } from "../../testing-usage";
import { invite, setAudience, shareDevice } from "../../testing-workzone";
import {
  type BilledModel,
  cancelAttempt,
  dispatchAttempt,
  doubtAttempt,
  prepareAttempt,
  settleAttempt,
} from "../ai-chat";

type Workspace = Awaited<ReturnType<typeof startUsageWorkspace>>;
type Session = Awaited<ReturnType<Workspace["open"]>>;
type Prompt = Awaited<ReturnType<Session["prompt"]>>;
const path = (s: Session) => `/api/v1/work-sessions/${s.id}`;

async function usage(client: TestClient, s: Session) {
  const response = await client.request("GET", path(s));
  expect(response.status).toBe(200);
  return response.body?.sessionUsage;
}

async function receipt(w: Workspace, s: Session, p: Prompt) {
  const grant = p.grant!;
  w.device.send({
    type: "usage.receipt",
    receipt: {
      version: 1,
      id: grant.id,
      sessionId: s.id,
      promptId: p.id,
      grantId: grant.id,
      runtime: "claude-code",
      model: grant.model,
      result: "completed",
      ordinal: 1,
      evidence: { coverage: "aggregate", inputTokens: 71, outputTokens: 20 },
    },
  });
  const ack = await w.device.next((f) => f.type === "usage.ack" && f.id === grant.id);
  expect(ack.accepted).toBe(true);
}

async function complete(w: Workspace, s: Session, p: Prompt, costUsd?: number) {
  w.device.event(s.id, {
    type: "prompt.completed",
    promptId: p.id,
    usage: { inputTokens: 100, outputTokens: 40 },
    ...(costUsd === undefined ? {} : { costUsd }),
  });
  await expect
    .poll(
      async () =>
        (await w.su.query("select status from app.work_prompts where id=$1", [p.id])).rows[0].status,
    )
    .toBe("completed");
}

let w: Workspace;
let admin: TestClient;
beforeAll(async () => {
  w = await startUsageWorkspace(false, true);
  admin = new TestClient(w.stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/auth/sign-in/email", {
        email: "admin@usage.test",
        password: "a-test-only-password",
      })
    ).status,
  ).toBe(200);
});
afterAll(async () => {
  await w?.stop();
});

it("reads the one settled receipt despite replay and a contradictory completion, only in the permitted session", async () => {
  const s = await w.open();
  const p = await s.prompt();
  await s.changeNextModel(p.id);
  await receipt(w, s, p);
  await receipt(w, s, p);
  await complete(w, s, p);
  expect(await s.rows()).toMatchObject([{ input_tokens: 71, state: "settled" }]);
  const visible = (organizationId: string, userId: string) =>
    w.stack.built.core.db.withTenant(
      { organizationId, userId },
      async (tx) =>
        (
          await tx.execute(sql`select current_user as role,
        (select count(*)::int from app.ai_usage_records where work_session_id=${s.id}) as ledger,
        (select count(*)::int from app.usage_attempts where grant_id=${p.grant!.id}) as attempts`)
        ).rows[0],
    );
  expect(await visible(w.org, w.userId)).toEqual({ role: "ocw_app", ledger: 1, attempts: 1 });
  expect(await visible(w.org, w.other.userId)).toMatchObject({ attempts: 0 });
  const outsider = await invite(w.stack, admin, "outsider@usage.test", "Outsider", "developer");
  const denied = async () => {
    const response = await outsider.client.request("GET", path(s));
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toMatch(/sessionUsage|yourCost|inputTokens|costMicrosUsd/);
  };
  await denied();
  const orgB = await moveToNewOrganization(w.su, outsider.userId, "developer");
  expect(MeResponse.parse((await outsider.client.request("GET", "/api/v1/me")).body).organization.id).toBe(
    orgB,
  );
  expect(await visible(orgB, outsider.userId)).toEqual({ role: "ocw_app", ledger: 0, attempts: 0 });
  await denied();
  expect(await usage(w.client, s)).toEqual({
    inputTokens: 71,
    outputTokens: 20,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    completeness: "aggregate",
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["aggregate", "unknown"] },
  });
  expect(await usage(w.client, await w.open())).toMatchObject({
    inputTokens: 0,
    outputTokens: 0,
    yourCost: null,
  });
  expect(await s.rows()).toHaveLength(1);
});

/** This fixture represents an immutable pre-upgrade row. New receipts always use settleAttempt. */
async function legacyInvocation(input: {
  execution: string;
  grant: string;
  ordinal: number;
  tokens: number;
  producer?: "work_zone" | "session_summary";
  payer?: string;
}) {
  const attempt = randomUUID();
  const payer = input.payer ?? w.userId;
  const ledger = randomUUID();
  await w.su.query(
    `insert into app.ai_usage_records(id,organization_id,requester_user_id,kind,subject_id,backend,
        provider,model_id,input_tokens,output_tokens,cached_input_tokens,reasoning_tokens,cost_micros_usd)
      values($1,$2,$3,'invocation',$4,'org_key','anthropic','claude-sonnet-5-5',$5,5,3,2,117)`,
    [ledger, w.org, payer, attempt, input.tokens],
  );
  await w.su.query(
    `insert into app.usage_attempts(id,organization_id,owner_user_id,producer,execution_key,ordinal,grant_id,backend,
        provider,model_id,policy_day,ledger_id,settled_at,state,coverage)
      values($1,$2,$3,$4,$5,$6,$7,'org_key','anthropic','claude-sonnet-5-5',current_date,$8,now(),'settled','measured')`,
    [
      attempt,
      w.org,
      payer,
      input.producer ?? "work_zone",
      input.execution,
      input.ordinal,
      input.grant,
      ledger,
    ],
  );
}

const accounting = async () => {
  const ledger = await w.su.query(
    "select id,kind,subject_id,requester_user_id,work_session_id,input_tokens,output_tokens,cost_micros_usd from app.ai_usage_records where organization_id=$1 order by id",
    [w.org],
  );
  const daily = await w.su.query(
    "select user_id,day,backend_class,generations,input_tokens,output_tokens,cost_micros_usd from app.ai_usage_daily where organization_id=$1 order by 1,2,3",
    [w.org],
  );
  const attempts = await w.su.query(
    "select id,state,ledger_id,owner_user_id,grant_id from app.usage_attempts where organization_id=$1 order by id",
    [w.org],
  );
  return { ledger: ledger.rows, daily: daily.rows, attempts: attempts.rows };
};

it("recovers old invocation rows by the exact prompt grant or first receipt after re-dispatch", async () => {
  const s = await w.open();
  const p = await s.prompt();
  await receipt(w, s, p);
  await complete(w, s, p);
  const grant = p.grant!.id;
  const execution = randomUUID();
  const first = await w.stack.built.core.db.withTenant(
    { organizationId: w.org, userId: w.userId },
    async (tx) => {
      const key = await prepareAttempt(tx, {
        producer: "work_zone",
        executionKey: execution,
        grantId: grant,
        ordinal: 1,
        model: { backend: "org_key", provider: "anthropic", modelId: "claude-sonnet-5-5" },
      });
      expect(await dispatchAttempt(tx, key)).toBe(true);
      return settleAttempt(
        tx,
        key,
        {
          coverage: "measured",
          inputTokens: 120,
          outputTokens: 12,
          cachedInputTokens: 20,
          reasoningTokens: 3,
        },
        { workSessionId: s.id },
      );
    },
  );
  expect(first.costMicrosUsd).toBe(324);
  await legacyInvocation({ grant, execution, ordinal: 2, tokens: 18 });
  // Another request on this execution grant, with only its later ordinal available.
  await legacyInvocation({ grant, execution: randomUUID(), ordinal: 2, tokens: 21 });
  await legacyInvocation({ grant, execution, ordinal: 3, tokens: 901, producer: "session_summary" });
  await legacyInvocation({ grant, execution, ordinal: 4, tokens: 902, payer: w.other.userId });
  await legacyInvocation({ grant: randomUUID(), execution: randomUUID(), ordinal: 2, tokens: 903 });
  await w.su.query(
    `insert into app.ai_usage_records(organization_id,requester_user_id,kind,subject_id,work_session_id,backend,provider,model_id,input_tokens,output_tokens)
      values($1,$2,'work_zone',uuidv7(),$3,'runtime','anthropic','old',10,2),
            ($1,$2,'session_summary',$3,$3,'org_key','anthropic','old',904,1)`,
    [w.org, w.userId, s.id],
  );
  const before = await accounting();
  const expected = {
    inputTokens: 240,
    outputTokens: 44,
    cachedInputTokens: 26,
    reasoningTokens: 7,
    completeness: "aggregate",
    yourCost: {
      costMicrosUsd: 558,
      estimatedMicrosUsd: null,
      coverage: ["aggregate", "historical", "measured", "unknown"],
    },
  };
  expect(await usage(w.client, s)).toEqual(expected);
  expect(await usage(w.client, s)).toEqual(expected);
  expect(await accounting()).toEqual(before);

  // A replacement grant cannot annex an older request merely by sharing its model or time.
  await w.su.query(
    "update app.work_prompts set execution_grant=jsonb_set(execution_grant,'{id}',to_jsonb($1::text)) where id=$2",
    [randomUUID(), p.id],
  );
  await legacyInvocation({ grant: randomUUID(), execution, ordinal: 5, tokens: 905 });
  const replaced = await accounting();
  expect(await usage(w.client, s)).toMatchObject({
    inputTokens: 219,
    outputTokens: 39,
    cachedInputTokens: 23,
    reasoningTokens: 5,
    yourCost: {
      costMicrosUsd: 441,
      coverage: ["aggregate", "historical", "measured", "unavailable", "unknown"],
    },
  });
  expect(await accounting()).toEqual(replaced);
});

it("keeps real proxy receipts and a direct aggregate independent on one migrated database", async ({
  onTestFinished,
}) => {
  const proxy = await attachUsageDevice(w.stack, w.su, admin, w.other.client, true);
  onTestFinished(() => proxy.device.close());
  const other = await proxy.open();
  const direct = await w.open();
  const p = await direct.prompt();
  await receipt(w, direct, p);
  await complete(w, direct, p);
  await other.prompt();
  expect(await other.generate()).toBe(200);
  expect(await other.generate(false)).toBe(200);
  await expect.poll(other.rows, { timeout: 5000 }).toHaveLength(2);
  const before = await accounting();
  expect(await usage(w.client, direct)).toMatchObject({ inputTokens: 71, outputTokens: 20 });
  expect(await usage(w.other.client, other)).toMatchObject({
    inputTokens: 206,
    cachedInputTokens: 6,
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["measured", "subscription"] },
  });
  expect(await accounting()).toEqual(before);
});

const metered = { backend: "org_key", provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const measured = { coverage: "measured", inputTokens: 10, outputTokens: 2 } as const;

/** Exercise the actual settlement and counter transaction with synthetic measurements. */
function charge(
  s: Session,
  evidence: InvocationEvidence,
  {
    payer = w.userId,
    model = metered,
    grant = randomUUID(),
  }: { payer?: string; model?: BilledModel; grant?: string } = {},
) {
  return w.stack.built.core.db.withTenant({ organizationId: w.org, userId: payer }, async (tx) => {
    const key = await prepareAttempt(tx, {
      producer: "work_zone",
      executionKey: randomUUID(),
      grantId: grant,
      ordinal: 1,
      model,
    });
    expect(await dispatchAttempt(tx, key)).toBe(true);
    return settleAttempt(tx, key, evidence, { workSessionId: s.id });
  });
}

it("waits for a late receipt after completion, never takes a device price and leaves uncertain calls alone", async () => {
  const s = await w.open();
  const p = await s.prompt();
  await complete(w, s, p, 5000);
  const before = await accounting();
  expect(await s.rows()).toHaveLength(0);
  expect(await usage(w.client, s)).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    completeness: "pending",
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["pending"] },
  });
  expect(await accounting()).toEqual(before);
  await receipt(w, s, p);
  await receipt(w, s, p);
  const after = await accounting();
  expect(await usage(w.client, s)).toMatchObject({
    inputTokens: 71,
    outputTokens: 20,
    completeness: "aggregate",
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["aggregate", "unknown"] },
  });
  expect(await accounting()).toEqual(after);

  const asPayer = w.stack.built.core.db;
  await asPayer.withTenant({ organizationId: w.org, userId: w.userId }, async (tx) => {
    const attempt = () =>
      prepareAttempt(tx, {
        producer: "work_zone",
        grantId: p.grant!.id,
        executionKey: randomUUID(),
        ordinal: 1,
        model: metered,
      });
    expect(await cancelAttempt(tx, await attempt())).toBe(true);
    const uncertain = await attempt();
    expect(await dispatchAttempt(tx, uncertain)).toBe(true);
    expect(await doubtAttempt(tx, uncertain)).toBe(true);
  });
  const uncertain = await accounting();
  expect(await usage(w.client, s)).toMatchObject({
    inputTokens: 71,
    outputTokens: 20,
    completeness: "partial",
    yourCost: {
      costMicrosUsd: null,
      estimatedMicrosUsd: null,
      coverage: ["aggregate", "in_doubt", "unknown"],
    },
  });
  expect(await accounting()).toEqual(uncertain);
});

it("separates a measured zero, estimated amounts, incomplete evidence and non-metered calls", async () => {
  const s = await w.open();
  const zero = await charge(s, {
    coverage: "measured",
    inputTokens: 1,
    cachedInputTokens: 1,
    outputTokens: 0,
  });
  expect(zero.costMicrosUsd).toBe(0);
  expect(await usage(w.client, s)).toEqual({
    inputTokens: 1,
    outputTokens: 0,
    cachedInputTokens: 1,
    reasoningTokens: 0,
    completeness: "recorded",
    yourCost: { costMicrosUsd: 0, estimatedMicrosUsd: null, coverage: ["measured"] },
  });
  await charge(s, { ...measured, coverage: "estimated" });
  await charge(s, { ...measured, coverage: "partial", inputTokens: 5, outputTokens: 1 });
  await charge(s, measured, { model: { ...metered, backend: "self_hosted" } });
  await charge(s, measured, { model: { ...metered, backend: "pool_claude" } });
  await charge(s, measured, { model: { ...metered, modelId: "no-local-price" } });
  const before = await accounting();
  const result = await usage(w.client, s);
  expect(result).toEqual({
    inputTokens: 46,
    outputTokens: 9,
    cachedInputTokens: 1,
    reasoningTokens: 0,
    completeness: "partial",
    yourCost: {
      costMicrosUsd: 0,
      estimatedMicrosUsd: 60,
      coverage: ["estimated", "measured", "partial", "self_hosted", "subscription", "unknown"],
    },
  });
  expect(await accounting()).toEqual(before);
  const parsed = WorkSessionUsage.parse(result);
  expect(WorkSessionUsage.safeParse({ ...parsed, inputTokens: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(
    false,
  );
  expect(WorkSessionUsage.safeParse({ ...parsed, requesterUserId: w.userId }).success).toBe(false);
  expect(
    WorkSessionUsage.safeParse({ ...parsed, yourCost: { ...parsed.yourCost, modelId: "unwanted" } }).success,
  ).toBe(false);
  const missing = await w.open();
  await charge(missing, { coverage: "unavailable" });
  expect(await usage(w.client, missing)).toMatchObject({
    completeness: "unavailable",
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["unavailable", "unknown"] },
  });
});

it("withholds an unsafe sum while preserving zero and the other price bucket", async () => {
  const s = await w.open();
  await w.su.query(
    `insert into app.ai_usage_records(organization_id,requester_user_id,kind,subject_id,work_session_id,backend,provider,model_id,input_tokens,output_tokens,cost_micros_usd,estimated)
     values ($1,$2,'work_zone',uuidv7(),$3,'org_key','anthropic','old',10,1,9007199254740991,false),
            ($1,$2,'work_zone',uuidv7(),$3,'org_key','anthropic','old',10,1,2,false),
            ($1,$2,'work_zone',uuidv7(),$3,'org_key','anthropic','old',10,1,0,true)`,
    [w.org, w.userId, s.id],
  );
  const before = await accounting();
  expect(await usage(w.client, s)).toMatchObject({
    inputTokens: 30,
    outputTokens: 3,
    yourCost: {
      costMicrosUsd: null,
      estimatedMicrosUsd: 0,
      coverage: ["estimated", "historical", "unavailable"],
    },
  });
  expect(await accounting()).toEqual(before);
});

it("keeps amounts and private coverage with each payer across both delivery paths, revocation and owner changes", async ({
  onTestFinished,
}) => {
  const s = await w.open();
  const { session } = WorkSessionDetail.parse((await w.client.request("GET", path(s))).body);
  await shareDevice(w.client, session.deviceId, w.other.userId);
  await setAudience(w.client, s.id, { kind: "people", userIds: [w.other.userId] });
  const viewer = w.other.client;
  const other = await subscribeTopic(w.stack.baseUrl, viewer, `user:${w.other.userId}`);
  onTestFinished(() => other.close());
  const shared = await subscribeTopic(w.stack.baseUrl, viewer, `ws:${s.id}`, 0);
  onTestFinished(() => shared.close());
  expect([other.outcome, shared.outcome]).toEqual(["subscribed", "subscribed"]);
  const privateModel = "private-receipt-marker";
  const a = await charge(s, { coverage: "estimated", inputTokens: 2145678, outputTokens: 12345 });
  const hidden = await charge(s, measured, {
    model: { ...metered, modelId: privateModel, backend: "self_hosted" },
  });
  expect(a.costMicrosUsd).toEqual(4414806);
  const noBill = await viewer.request("GET", path(s));
  expect(noBill.status).toBe(200);
  expect(noBill.body?.sessionUsage).toEqual({
    inputTokens: 2145688,
    outputTokens: 12347,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    completeness: "recorded",
    yourCost: null,
  });
  const b = await charge(s, measured, { payer: w.other.userId });
  const exposure = [a.id, hidden.id, b.id, a.subjectId!, b.subjectId!, privateModel, String(a.costMicrosUsd)];
  const before = await accounting();
  const mine = await usage(w.client, s);
  const theirs = await usage(viewer, s);
  const totals = { inputTokens: 2145698, outputTokens: 12349, cachedInputTokens: 0, reasoningTokens: 0 };
  expect(mine).toEqual({
    ...totals,
    completeness: "partial",
    yourCost: {
      costMicrosUsd: null,
      estimatedMicrosUsd: 4414806,
      coverage: ["estimated", "measured", "self_hosted"],
    },
  });
  expect(theirs).toEqual({
    ...totals,
    completeness: "recorded",
    yourCost: {
      costMicrosUsd: 40,
      estimatedMicrosUsd: null,
      coverage: ["measured"],
    },
  });
  expect(await usage(admin, s)).toEqual({ ...totals, completeness: "recorded", yourCost: null });
  const title = "Updated usage fixture";
  const renamed = await w.client.request("PATCH", path(s), { title });
  expect(renamed.status).toBe(200);
  await shared.waitFor(() =>
    shared
      .durable(EventTypes.workSessionUpdated)
      .some((f) => f.topic === `ws:${s.id}` && JSON.stringify(f.data).includes(title)),
  );
  await other.waitFor(() =>
    other.frames.some(
      (f) =>
        f.op === "eph" &&
        f.topic === `user:${w.other.userId}` &&
        f.type === EventTypes.workSessionUpdated &&
        JSON.stringify(f.data).includes(title),
    ),
  );
  const listed = await viewer.request("GET", "/api/v1/work-sessions");
  expect(listed.status).toBe(200);
  expect(JSON.stringify(listed.body)).toContain(s.id);
  const detail = await viewer.request("GET", path(s));
  expect(detail.body?.sessionUsage).toEqual(theirs);
  await setAudience(w.client, s.id, { kind: "owner" });
  await shared.waitFor(() => shared.frames.some((f) => f.op === "revoked"));
  const denied = await viewer.request("GET", path(s));
  expect(denied.status).toBe(404);
  for (const data of [listed.body, renamed.body, other.frames, shared.frames, denied.body]) {
    expect(JSON.stringify(data)).not.toMatch(
      /sessionUsage|yourCost|estimatedMicrosUsd|costMicrosUsd|self_hosted/,
    );
  }
  const visible = JSON.stringify([
    noBill.body,
    detail.body,
    listed.body,
    renamed.body,
    other.frames,
    shared.frames,
    denied.body,
  ]);
  for (const marker of exposure) expect(visible).not.toContain(marker);
  expect(await accounting()).toEqual(before);

  await w.su.query("update app.work_sessions set created_by=$1 where id=$2", [w.other.userId, s.id]);
  expect(await usage(viewer, s)).toEqual(theirs);
  expect(await usage(w.client, s)).toEqual(mine);
  expect(await accounting()).toEqual(before);
});
