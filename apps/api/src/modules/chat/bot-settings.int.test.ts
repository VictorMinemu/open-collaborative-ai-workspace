import { BotChatSettingsView, MessagePage } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";

let s: BotChatStack;
const sonnet = "anthropic/claude-sonnet-5-5",
  opus = "anthropic/claude-opus-5-5",
  haiku = "anthropic/claude-haiku-4-5";
const url = (id: string) => `${s.path(id)}/bot-settings`;
const view = async (id: string) =>
  BotChatSettingsView.parse(await ok(s.sam.request("GET", url(id)) as Promise<Res>));
const set = (id: string, body: unknown) => s.sam.request("PUT", url(id), body) as Promise<Res>;
beforeAll(async () => {
  s = await startBotChatStack();
  await ok(
    s.victor.request("POST", "/api/v1/model-providers", {
      provider: "anthropic",
      apiKey: "fake-no-provider-connection",
      allowedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"],
    }) as Promise<Res>,
  );
  await s.su.query(
    "update app.agents set model_provider='anthropic',model_id='claude-sonnet-5-5' where id=$1",
    [s.botId],
  );
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
describe("per-chat model and effort", () => {
  it("sends no override by default and applies Automatic only from the next dispatch", async () => {
    const { id, event } = await s.open();
    expect(event.model).toBeUndefined();
    expect(event.effort).toBeUndefined();
    const v = await view(id);
    expect(v.setting).toBeNull();
    expect(v.catalog[0]).toMatchObject({
      ref: sonnet,
      reasoning: true,
      isDefault: true,
      allowed: true,
      costFactor: { value: 1, basis: "prices" },
    });
    expect(v.catalog.find((m) => m.ref === opus)).toMatchObject({
      reasoning: true,
      costFactor: { value: 2, basis: "prices" },
    });
    const waiting = await s.post(id, "second");
    await ok(set(id, { modelMode: "auto", autoPreference: "smartest" }));
    await s.done(event);
    const next = await s.mention(waiting.id);
    expect(next.model).toEqual({ provider: "anthropic", modelId: "claude-opus-5-5" });
    expect(next.effort).toBe("high");
    const answer = await s.reply(next, "here it is");
    await s.done(next);
    const rows = await s.su.query(
      "select model_ref,model_choice,effort from app.agent_turns where event_id=$1",
      [next.eventId],
    );
    expect(rows.rows[0]).toEqual({ model_ref: opus, model_choice: "auto", effort: "high" });
    const page = MessagePage.parse(await ok(s.sam.request("GET", `${s.path(id)}/messages`) as Promise<Res>));
    expect(page.messages.find((m) => m.id === answer.messageId)?.turnModel).toMatchObject({
      auto: true,
      fallback: false,
      label: v.catalog.find((m) => m.ref === opus)?.label,
    });
    for (const client of [s.victor, s.alex, s.eve]) {
      const hidden = await client.request("GET", `${s.path(id)}/messages`);
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(hidden.body)).not.toContain("turnModel");
    }
    const audit = await s.su.query(
      "select metadata from app.audit_events where action='bot_chat.settings_changed' and metadata->>'conversationId'=$1",
      [id],
    );
    expect(audit.rows[0].metadata).toEqual({
      agentId: s.botId,
      conversationId: id,
      modelMode: "auto",
      modelRefChanged: false,
      effort: null,
    });
  });
  it("marks Automatic estimates until this chat has 20 Automatic turns, then shows their mix only on the current preference", async () => {
    const { id, event } = await s.open();
    await s.done(event);
    await ok(set(id, { modelMode: "auto", autoPreference: "balanced" }));
    await s.su.query(
      `with turns as (
       insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,model_ref,model_choice,done_at)
       select gen_random_uuid(),$1,$2,$3,$4,'dm',gen_random_uuid(),case when i<=20 then $5 else $6 end,
         case when i<=10 or i between 21 and 29 then 'auto' else 'fixed' end,now()
       from generate_series(1,40) i
       returning event_id,model_ref)
       insert into app.ai_usage_records(organization_id,requester_user_id,subject_id,conversation_id,kind,backend,provider,model_id,input_tokens,output_tokens,cost_micros_usd)
       select $1,$3,event_id,$4,'agent_turn','org_key','anthropic',split_part(model_ref,'/',2),100,25,case when model_ref=$5 then 100 else 180 end from turns`,
      [s.orgA, s.botId, s.samId, id, sonnet, opus],
    );
    await s.core.bus.pub.del(`ocw:cost-factor:${s.orgA}`);
    const thin = await view(id);
    expect(thin.current.factor).toEqual({ basis: "prices", value: 1 });
    expect(thin.auto.balanced).toEqual(thin.current.factor);
    expect(thin.auto.smartest).toEqual({ basis: "prices", value: 1.8 });
    await s.su.query(
      `update app.agent_turns set model_choice='auto' where event_id=(
       select event_id from app.agent_turns where conversation_id=$1 and model_choice='fixed' and model_ref=$2 limit 1)`,
      [id, opus],
    );
    const full = await view(id);
    expect(full.current.factor).toEqual({ basis: "usage", value: 1.4 });
    expect(full.auto.balanced).toEqual(full.current.factor);
    expect(full.auto.smartest).toEqual({ basis: "prices", value: 1.8 });
    const untouched = await s.open();
    await ok(set(untouched.id, { modelMode: "auto", autoPreference: "balanced" }));
    expect((await view(untouched.id)).current.factor).toEqual({ basis: "prices", value: 1 });
    for (const client of [s.alex, s.victor, s.eve])
      expect((await client.request("GET", url(id))).status).toBe(404);
  });
  it("steps Balanced up one tier from server-side facts, pins effort and falls back on revocation", async () => {
    const { id, event } = await s.open();
    await s.done(event);
    await ok(set(id, { modelMode: "auto", autoPreference: "balanced", effort: "low" }));
    const long = await s.mention((await s.post(id, "a".repeat(1501))).id);
    expect(long.model?.modelId).toBe("claude-opus-5-5");
    expect(long.effort).toBe("low");
    await s.done(long);
    await ok(set(id, { modelMode: "fixed", modelRef: haiku, effort: "medium" }));
    const fixed = await s.mention((await s.post(id, "hello")).id);
    expect(fixed.model?.modelId).toBe("claude-haiku-4-5");
    expect(fixed.effort).toBe("medium");
    await s.done(fixed);
    await s.su.query(
      "insert into app.bot_policies (organization_id,personal_allowed_models) values ($1,$2) on conflict (organization_id) do update set personal_allowed_models=excluded.personal_allowed_models",
      [s.orgA, [sonnet]],
    );
    try {
      expect((await view(id)).current.notAllowed).toBe(true);
      const fallback = await s.mention((await s.post(id, "hi")).id);
      expect(fallback.model?.modelId).toBe("claude-sonnet-5-5");
      expect(
        (await s.su.query("select model_choice from app.agent_turns where event_id=$1", [fallback.eventId]))
          .rows[0].model_choice,
      ).toBe("fallback");
    } finally {
      await s.su.query("update app.bot_policies set personal_allowed_models='{}' where organization_id=$1", [
        s.orgA,
      ]);
    }
  });
  it("rejects invalid models, effort, cross-tenant and non-owner access", async () => {
    const { id } = await s.open();
    expect((await set(id, { modelMode: "fixed", modelRef: "openai/no" })).status).toBe(422);
    expect((await set(id, { modelMode: "fixed", modelRef: "mock/mock-1", effort: "high" })).status).toBe(422);
    for (const client of [s.victor, s.alex, s.eve]) {
      expect((await client.request("GET", url(id))).status).toBe(404);
      expect((await client.request("PUT", url(id), { modelMode: "auto" })).status).toBe(404);
    }
  });
  it("only bot.configure can widen a team DM catalog, within the organization's policy", async () => {
    const path = `/api/v1/agents/${s.scoutId}`;
    expect((await view(s.samDm)).catalog).toHaveLength(1);
    expect((await s.sam.request("PATCH", path, { chatModels: [opus] })).status).toBe(403);
    expect((await s.eve.request("PATCH", path, { chatModels: [opus] })).status).toBe(404);
    expect((await s.victor.request("PATCH", path, { chatModels: ["openai/not-allowed"] })).status).toBe(422);
    await ok(s.victor.request("PATCH", path, { chatModels: [opus, opus] }) as Promise<Res>);
    expect((await view(s.samDm)).catalog.map((m) => m.ref)).toEqual(["mock/mock-1", opus]);
  });
  it("bounds the picker and the cell to the same catalog", async () => {
    await s.su.query(
      "update app.model_providers set allowed_models=$1 where organization_id=$2 and provider='anthropic'",
      [["claude-sonnet-5-5", ...Array.from({ length: 30 }, (_, i) => `model-${i}`)], s.orgA],
    );
    const refs = Array.from({ length: 20 }, (_, i) => `anthropic/model-${i}`);
    const patch = (chatModels: string[]) =>
      s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}`, { chatModels });
    expect((await patch(refs)).status).toBe(422);
    expect((await patch(["mock/mock-1", ...refs.slice(0, 19)])).status).toBe(200);
    expect((await view(s.samDm)).catalog).toHaveLength(20);
    const catalog = (await view(s.personalDm)).catalog;
    expect(catalog).toHaveLength(20);
    const response = await fetch(`${s.stack.baseUrl}/agent-channel/v1/cell`, {
      headers: { authorization: `Bearer ${SANDBOX_CELL_TOKEN}` },
    });
    const snapshot = (await response.json()) as { agents: { id: string; extraModelRefs?: string[] }[] };
    expect(new Set(snapshot.agents.find((a) => a.id === s.botId)?.extraModelRefs)).toEqual(
      new Set(catalog.slice(1).map((m) => m.ref.replace(/^mock\//, "fake/"))),
    );
  });
});
