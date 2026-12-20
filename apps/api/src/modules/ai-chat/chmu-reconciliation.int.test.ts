import { randomUUID } from "node:crypto";
import { PersonalUsage } from "@ocw/contracts";
import { expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { ok } from "../../testing-connectors";
import { meetingAudio } from "../../testing-meeting-audio";
import { projectChat } from "../../testing-meeting-review";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";
import { attachUsageDevice } from "../../testing-usage";
import { botSamples, expectedCalls, expectedPersonal, expectedPolicy } from "./chmu-receipt-fixtures";

async function ordinary(w: MeetingWorld) {
  const body = {
    clientMessageId: randomUUID(),
    body: "Account for this. [[echo-model]] [[title:My report]]",
    model: w.meetingModel,
  };
  const send = () => w.sam.request("POST", "/api/v1/ai-chats", body);
  const first = await ok(send(), 201);
  const key = String(first.generation.id);
  await expect
    .poll(
      async () =>
        Number(
          (await w.su.query("select count(*) from app.ai_usage_records where generation_id=$1", [key]))
            .rows[0].count,
        ),
      { timeout: 30000 },
    )
    .toBe(2);
  const second = await send();
  expect([200, 201]).toContain(second.status);
  expect((await ok(second, second.status)).generation.id).toBe(key);
  return key;
}
async function twoAttempts(w: MeetingWorld, cellToken: string) {
  const agent = await ok(
    w.victor.request("POST", "/api/v1/agents", {
      name: "Reviewer",
      username: "reviewer",
      instructions: "Review a synthetic report.",
      modelProvider: "mock",
      modelId: "mock-1",
    }),
  );
  // The project owner and the person commissioning the work are different.
  const channel = await projectChat(w);
  await ok(
    w.victor.request("POST", "/api/v1/channels/" + channel.id + "/members", { kind: "agent", id: agent.id }),
  );
  const msg = await ok(
    w.sam.request("POST", "/api/v1/conversations/" + channel.id + "/messages", {
      body: "@reviewer check a report",
      mentions: [{ kind: "agent", id: agent.id }],
    }),
  );
  const { rows } = await w.su.query(
    `select payload->>'eventId' as event_id from app.stream_events
  where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2 and payload->'agent'->>'id'=$3`,
    ["cell:" + w.orgA, msg.id, agent.id],
  );
  expect(rows).toHaveLength(1);
  const eventId = String(rows[0].event_id),
    agentId = String(agent.id);
  async function cell(path: string, body: unknown) {
    const res = await fetch(w.stack.baseUrl + "/agent-channel/v1" + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { authorization: "Bearer " + cellToken, "content-type": "application/json" },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; grantId: string };
  }
  const path = "/turns/" + eventId;
  const replay = [];
  for (const [i, usage] of botSamples.entries()) {
    const claim = {
      agentId,
      capability: "attempt_v1",
      ordinal: i + 1,
      requestKey: randomUUID(),
      modelRef: "mock/mock-1",
    };
    const grant = await cell(path + "/usage-claims", claim);
    expect((await cell(path + "/usage-claims", claim)).id).toBe(grant.id);
    const receipt = {
      ordinal: claim.ordinal,
      requestKey: claim.requestKey,
      id: grant.id,
      grantId: grant.grantId,
      result: "completed",
      evidence: { coverage: "measured", ...usage },
    };
    const deliver = () => cell("/usage-receipts", { eventId, agentId, receipt });
    await deliver();
    replay.push(deliver);
  }
  await cell(path + "/done", {
    agentId,
    outcome: "replied",
    usage: {
      capability: "aggregate",
      provider: "mock",
      modelId: "mock-1",
      inputTokens: 300,
      outputTokens: 47,
      cachedInputTokens: 20,
      reasoningTokens: 7,
    },
  });
  for (const deliver of replay) await deliver();
  return eventId;
}
async function privateGeneration(w: MeetingWorld) {
  const path = "/api/v1/me/incognito";
  const { reviewId } = await ok(w.sam.request("GET", path));
  const { leaseId } = await ok(w.sam.request("POST", path + "/open", { reviewId }), 201);
  const body = {
    leaseId,
    requestId: randomUUID(),
    dialogue: [{ role: "user", text: "[[private:" + randomUUID() + "]]" }],
  };
  const turn = () =>
    fetch(w.stack.baseUrl + path + "/turn", {
      method: "POST",
      headers: { origin: WEB_ORIGIN, cookie: w.sam.cookieHeader, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const res = await turn();
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  const duplicate = await turn();
  expect(duplicate.status).toBe(409);
  await duplicate.arrayBuffer();
  await w.sam.request("POST", path + "/end", { leaseId });
}
async function minutes(w: MeetingWorld) {
  const audio = meetingAudio(w);
  const id = await audio.open(2),
    part = await audio.upload(id, 0, 2);
  expect(part.status).toBe(200);
  const request = {
    source: "audio",
    requestId: randomUUID(),
    model: w.meetingModel,
    audio: { id, fragments: [{ requestKey: part.requestKey, text: part.body.text }] },
  };
  const result = await ok(w.invoke("POST", "/minutes", request));
  expect((await w.invoke("POST", "/minutes", request)).status).toBe(409);
  const saved = await ok(
    w.invoke("POST", "/drafts", { proof: result.proof, document: result.document, confirm: true }),
    201,
  );
  const { id: channelId } = await projectChat(w);
  const base = "/drafts/" + saved.id;
  const { actionHash, fields } = await ok(
    w.invoke("POST", base + "/preview", { channelId, revision: 1, fields: ["summary"] }),
  );
  const publish = () => ok(w.invoke("POST", base + "/publish", { actionHash, fields }));
  expect((await publish()).messageId).toBe((await publish()).messageId);
}
it("reconciles independent seven-call and one-transcription evidence after every producer replays its delivery", async () => {
  const cellToken = "synthetic-cell-" + randomUUID();
  const w = await startMeetingWorld({ reconciliation: cellToken });
  const day = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
  try {
    await ok(w.victor.request("PATCH", "/api/v1/members/" + w.samId + "/role", { role: "developer" }));
    await ok(w.victor.request("PUT", "/api/v1/ai-chat/policy", { orgKeyDailyGenerations: 3 }));
    const generation = await ordinary(w);
    const botEvent = await twoAttempts(w, cellToken);
    const project = await attachUsageDevice(w.stack, w.su, w.victor, w.sam, true, true);
    try {
      const run = await project.open();
      const prompt = await run.prompt();
      expect(await run.generate()).toBe(200);
      await expect.poll(run.rows, { timeout: 20000 }).toHaveLength(1);
      project.device.event(run.id, {
        type: "prompt.completed",
        promptId: prompt.id,
        usage: { inputTokens: 103, outputTokens: 20 },
      });
      await expect.poll(run.rows).toHaveLength(1);
    } finally {
      await project.device.close();
    }
    await privateGeneration(w);
    await minutes(w);
    const ledger = await w.su.query(
      `select a.producer,a.ordinal,a.state,a.coverage,a.policy_day::text,
   a.execution_key,a.grant_id,a.owner_user_id,u.requester_user_id,u.generation_id,u.id,u.kind,u.backend,u.model_id,
   u.input_tokens,u.output_tokens,coalesce(u.cached_input_tokens,0) as cached,coalesce(u.reasoning_tokens,0) as reasoning,
   u.cost_micros_usd::text,u.price_ref from app.usage_attempts a full join app.ai_usage_records u on u.id=a.ledger_id
   where coalesce(a.organization_id,u.organization_id)=$1 order by a.producer,a.ordinal`,
      [w.orgA],
    );
    expect(ledger.rows).toHaveLength(7);
    expect(new Set(ledger.rows.map((x) => x.id)).size).toBe(7);
    for (const row of ledger.rows) {
      const id = String(row.producer) + "." + String(row.ordinal);
      expect(row).toMatchObject({
        state: "settled",
        coverage: "measured",
        owner_user_id: w.samId,
        requester_user_id: w.samId,
        policy_day: day,
      });
      expect(row.grant_id).toBeTruthy();
      expect(expectedCalls).toHaveProperty([id]);
      expect(row).toMatchObject(expectedCalls[id]!);
      if (row.producer === "chat" || row.producer === "title") expect(row.generation_id).toBe(generation);
      if (row.producer === "agent_turn") expect(row.execution_key).toBe(botEvent);
    }
    const daily = await w.su.query(
      `select generations,input_tokens::text,output_tokens::text,cost_micros_usd::text
    from app.ai_usage_daily where organization_id=$1 and day=$2 and user_id=$3`,
      [w.orgA, day, w.samId],
    );
    expect(daily.rows).toEqual([expectedPolicy]);
    const audio = await w.su.query(
      "select user_id,audio_ms from app.dictation_usage_records where organization_id=$1",
      [w.orgA],
    );
    expect(audio.rows).toEqual([{ user_id: w.samId, audio_ms: 2000 }]);
    const query = "/api/v1/me/usage?from=" + day + "&until=" + tomorrow;
    const usage = PersonalUsage.parse(await ok(w.sam.request("GET", query)));
    expect(usage.total).toEqual(expectedPersonal);
    expect(usage.groups.map((group) => group.activity).sort()).toEqual([
      "agents",
      "chat",
      "dictation",
      "meetings",
      "private",
      "work_zone",
    ]);
    expect((await ok(w.sam.request("GET", query + "&activity=agents"))).total.calls).toBe("2");
    for (const viewer of [w.alex, w.victor, w.eve]) {
      expect((await ok(viewer.request("GET", query))).total.calls).toBe("0");
      expect((await viewer.request("GET", query + "&userId=" + w.samId)).status).toBe(400);
    }
    const compat = await ok(w.sam.request("GET", "/api/v1/me/ai-usage/report?days=7&groupBy=model"));
    // The original report can only express the answer and its title. Both
    // bot calls must remain visible exclusively in the broader report.
    expect(compat.totals).toMatchObject({ inputTokens: 200, outputTokens: 21, generations: 1 });
    expect(compat.rows.map((row: { kind: string }) => row.kind).sort()).toEqual(["chat", "title"]);
    const org = await ok(w.victor.request("GET", "/api/v1/ai-usage/report?days=7&groupBy=user"));
    expect(org.totals).toEqual(compat.totals);
    const notices = await w.su.query(
      "select kind from app.notices where user_id=$1 and kind='usage.budget'",
      [w.samId],
    );
    expect(notices.rowCount).toBe(1);
    const bands = await w.su.query("select band from app.usage_bands where owner_user_id=$1 order by band", [
      w.samId,
    ]);
    expect(bands.rows).toEqual([{ band: 80 }, { band: 95 }]);
  } finally {
    await w.stop();
  }
}, 300000);
