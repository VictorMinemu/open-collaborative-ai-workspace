import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { BUILTIN_TOOLS, ChannelList, composeNoticeTitle, EventTypes, NotificationList } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { attachmentKey } from "./modules/artifact";
import { startSecondInstance, subscribeConv, subscribeTopic } from "./testing-ai";
import { eventually } from "./testing-device";
import { ownerPath } from "./testing-external-mcp";
import { entry, file, preview, route, upload } from "./testing-key-import";
import { assertKeysContainment, keysCanaries, syntheticFinding } from "./testing-keys";
import { useChannel } from "./testing-keys-channel";
import { afterCutoff, fixtureAuthorization, fixtureRpc } from "./testing-mcp-client";
import { linkFixture } from "./testing-mcp-links";
import { aliasInput, getProfiles, saveProfile } from "./testing-profiles";
import { govern } from "./testing-quorum";
import { startTestInference } from "./testing-search-tei";
import { startTestStorage, type TestStorage, uploadAttachment } from "./testing-storage";
import {
  decideAs,
  type Fixture,
  ok,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "./testing-tool-approvals";

it("rejects each fabricated marker before publishing any sample, including encoded, nested and compressed projections", () => {
  const c = keysCanaries();
  expect(() =>
    assertKeysContainment(c, { operation: "profile.created", result: "allowed", count: 1 }),
  ).not.toThrow();
  for (const marker of Object.values(c.values)) {
    for (const sample of [
      marker,
      { list: [{ field: marker }] },
      Buffer.from(marker),
      Buffer.from(marker).toString("base64url"),
      gzipSync(Buffer.from(`nested-${marker}`)),
      { body: Buffer.from(JSON.stringify({ privateField: marker })).toString("base64url") },
      gzipSync(Buffer.from(`nested-${marker}`)).toString("base64"),
    ]) {
      expect(() => assertKeysContainment(c, sample)).toThrow(
        /^A protected fixture reached a public projection$/,
      );
    }
  }
});

const inspected = [
  "app.audit_events",
  "app.stream_events",
  "app.messages",
  "app.message_versions",
  "app.message_cards",
  "app.notices",
  "app.notifications",
  "app.attachments",
  "app.secrets",
  "app.vault_items",
  "app.signin_profiles",
  "app.browser_contexts",
  "app.browser_sessions",
  "app.agent_turns",
  "app.ai_generations",
  "app.bot_tasks",
  "app.approval_requests",
  "app.approval_review_bindings",
  "app.approval_votes",
  "app.key_use_requests",
  "app.key_use_grants",
  "app.key_use_events",
  "app.key_import_receipts",
  "app.search_documents",
  "app.search_chunks",
  "app.mcp_subject_links",
  "app.mcp_user_consents",
  "pgboss.job",
] as const;

async function inspect(
  f: Fixture,
  markers: Parameters<typeof assertKeysContainment>[0],
  ...outputs: unknown[]
) {
  assertKeysContainment(markers, f.stack.logs, f.stack.fake.requests(), ...outputs);
  const populated = new Set<string>();
  for (const table of inspected) {
    // Only the fixed, reviewable list above, on the integration fixture's own ephemeral DB.
    const stored = await f.su.query<{ sample: string }>(
      `select row_to_json(t)::text as sample from ${table} t`,
    );
    if (stored.rowCount) populated.add(table);
    assertKeysContainment(markers, stored.rows);
  }
  expect(populated.has("app.audit_events")).toBe(true);
  await inspectBus(f, markers);
  return populated;
}

async function inspectBus(f: Fixture, markers: Parameters<typeof assertKeysContainment>[0]) {
  const redis = f.stack.built.core.bus.pub;
  for await (const names of redis.scanIterator({ COUNT: 50 })) {
    assertKeysContainment(markers, names);
    for (const key of names) {
      const type = await redis.type(key);
      let observed: unknown;
      if (type === "string") observed = await redis.get(key);
      else if (type === "hash") observed = await redis.hGetAll(key);
      else if (type === "list") observed = await redis.lRange(key, 0, -1);
      else if (type === "set") observed = await redis.sMembers(key);
      else if (type === "zset") observed = await redis.zRange(key, 0, -1);
      else if (type === "stream") observed = await redis.xRange(key, "-", "+");
      else if (type !== "none") throw Error("Unexpected Redis data type in the disposable stack");
      assertKeysContainment(markers, observed);
    }
  }
}

describe("private fields through real owner controls and competing review", () => {
  const fixture = useChannel();
  it("checks each Redis container in the disposable stack and retains no fabricated observation", async () => {
    const f = fixture.setup();
    const redis = f.stack.built.core.bus.pub;
    const markers = keysCanaries();
    const key = `synthetic:${randomUUID()}`;
    const sample = markers.values.challenge;
    for (const seed of [
      () => redis.set(key, sample),
      () => redis.hSet(key, "test", sample),
      () => redis.rPush(key, sample),
      () => redis.sAdd(key, sample),
      () => redis.zAdd(key, { score: 1, value: sample }),
      () => redis.xAdd(key, "*", { test: sample }),
    ]) {
      try {
        await seed();
        await expect(inspectBus(f, markers)).rejects.toThrow(
          /^A protected fixture reached a public projection$/,
        );
      } finally {
        await redis.del(key);
      }
    }
    await inspectBus(f, markers);
  });
  it("keeps private values out of requester and reviewer history, model requests, replay, search, seals and background work", async () => {
    const f = fixture.setup(),
      markers = keysCanaries(),
      m = markers.values;
    const events = await subscribeTopic(f.stack.baseUrl, f.sam, `user:${f.samId}`);
    const convo = await subscribeConv(f.stack.baseUrl, f.sam, f.dm);
    try {
      expect(events.outcome).toBe("subscribed");
      expect(convo.outcome).toBe("subscribed");
      const alias = await saveProfile(f.sam, { ...aliasInput(), username: m.username, password: m.password });
      expect((await getProfiles(f.sam)).items.some((x) => x.id === alias)).toBe(true);
      expect((await getProfiles(f.eve)).items.some((x) => x.id === alias)).toBe(false);
      const bytes = file(
        {
          ...entry(),
          name: m.input,
          notes: m.hidden,
          login: {
            username: m.mailbox,
            password: m.configuration,
            uris: [{ uri: "https://portal.example" }],
          },
        },
        { type: 4, name: `/private/${m.path}/sample.json`, notes: m.worker },
      );
      const previewed = await preview(f, bytes);
      const path = `${route}/${previewed.receiptId}`;
      expect((await f.eve.request("DELETE", path)).status).toBe(404);
      expect((await f.sam.request("DELETE", path)).status).toBe(200);
      expect((await upload(f, f.sam, "preview", Buffer.from(`{"items":[{"name":"${m.worker}"`))).status).toBe(
        400,
      );
      const model = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" };
      const benign = await ok(
        f.victor.request("POST", "/api/v1/ai-chats", {
          model,
          clientMessageId: randomUUID(),
          body: "Show a test result",
        }),
        201,
      );
      await eventually(async () => f.stack.fake.requests().length > 0);
      const refused = await f.victor.request("POST", `/api/v1/ai-chats/${benign.chat.id}/messages`, {
        model,
        clientMessageId: randomUUID(),
        body: `${syntheticFinding()} ${m.worker}`,
      });
      expect(refused.status).toBe(400);
      await govern(f, { tool: BUILTIN_TOOLS.httpRequest });
      const { call, state, authorize, get } = await fixture.start("/v1/private", m.key);
      const prior = fixture.hits();
      expect((await call()).code).toBe("key_use_pending");
      const first = await state();
      if (!first?.approval_id) throw Error("Missing paired approval");
      await authorize();
      await events.waitFor(() => events.durable(EventTypes.keyUseUpdated).length > 0);
      expect((await decideAs(f, f.marta, first.approval_id, "approved")).status).toBe(200);
      expect(fixture.hits()).toBe(prior);
      expect((await decideAs(f, f.luis, first.approval_id, "approved")).status).toBe(200);
      const eventId = (await state())?.continuation_id;
      if (!eventId) throw Error("No authorized continuation");
      const results = await Promise.all([call({ eventId }), call({ eventId })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(fixture.hits()).toBe(prior + 1);
      expect(convo.durable().length).toBeGreaterThan(0);
      const publicOutputs = [
        await get(),
        await getProfiles(f.sam),
        previewed,
        refused.body,
        events.frames,
        convo.frames,
        results,
      ];
      const sinks = await inspect(f, markers, publicOutputs);
      for (const table of [
        "app.message_cards",
        "app.stream_events",
        "app.secrets",
        "app.approval_votes",
        "app.key_use_events",
        "app.ai_generations",
      ])
        expect(sinks.has(table)).toBe(true);
      const rows = await f.su.query<{
        actor_kind: string;
        actor_id: string;
        agent_id: string;
        user_id: string;
        session_id: string | null;
        action: string;
        result: string;
      }>(
        "select actor_kind, actor_id,agent_id,user_id,session_id,action,result from app.audit_events where organization_id=$1 and resource_id=$2 and action like 'key_use.%' order by occurred_at",
        [f.orgA, first.id],
      );
      expect(rows.rows.map((r) => r.action).sort()).toEqual(
        [
          "key_use.pending",
          "key_use.granted",
          "key_use.returned",
          "key_use.claimed",
          "key_use.consumed",
        ].sort(),
      );
      expect(
        rows.rows.every((r) => r.user_id === f.samId && r.agent_id === f.keeperId && r.result === "success"),
      ).toBe(true);
      expect(rows.rows.find((r) => r.action === "key_use.granted")).toMatchObject({
        actor_kind: "user",
        actor_id: f.samId,
        session_id: expect.any(String),
      });
      expect(rows.rows.find((r) => r.action === "key_use.claimed")).toMatchObject({
        actor_kind: "agent",
        actor_id: f.keeperId,
      });
      const other = await startSecondInstance(f.stack);
      try {
        const again = await subscribeTopic(other.baseUrl, f.sam, `user:${f.samId}`);
        try {
          expect(again.outcome).toBe("subscribed");
          const next = await fixture.start();
          expect((await next.call()).code).toBe("key_use_pending");
          await again.waitFor(() => again.durable(EventTypes.keyUseUpdated).length > 0);
          assertKeysContainment(markers, again.frames);
        } finally {
          again.close();
        }
      } finally {
        await other.stop();
      }
    } finally {
      events.close();
      convo.close();
    }
  }, 60000);
});

describe("issuer callback, protected timeout and post-restart status", () => {
  const setup = linkFixture();
  it("does not send callback material or bearer values to app diagnostics, recordings or any persisted projection", async () => {
    const { f, server, begin, approve, finish, read, prepare, consent, revoke } = setup();
    const markers = keysCanaries();
    const attempt = await approve(await begin());
    attempt.searchParams.set("code", markers.values.challenge);
    await finish(attempt);
    const failed = await read();
    expect(failed.pending?.status).toBe("failed");
    expect(failed.grants).toHaveLength(0);
    if (!failed.pending) throw Error("Missing failed link");
    expect((await f.sam.request("DELETE", `${ownerPath}/pending/${failed.pending.id}`)).status).toBe(200);
    expect((await consent(await prepare())).status).toBe(200);
    const grant = (await read()).grants[0];
    if (!grant) throw Error("No permitted control");
    await afterCutoff(grant.issuedAt);
    const bearer = (await fixtureAuthorization(server)).access_token;
    const proof = { ...markers, values: { ...markers.values, token: bearer } };
    expect((await fixtureRpc(f, bearer)).status).toBe(200);
    const barrier = server.delayInspection();
    try {
      const pending = fixtureRpc(f, bearer);
      await barrier.entered;
      expect((await pending).status).toBe(401);
    } finally {
      barrier.release();
    }
    expect((await revoke(grant.id)).status).toBe(200);
    const worker = await buildApp(f.stack.env, {
      logger: false,
      secretStore: f.stack.built.core.secretStore,
    });
    try {
      const baseUrl = await worker.app.listen({ host: "127.0.0.1", port: 0 });
      expect((await fixtureRpc({ ...f, stack: { ...f.stack, baseUrl } }, bearer)).status).toBe(401);
    } finally {
      await worker.close();
    }
    const sinks = await inspect(f, proof, failed, await read());
    expect(sinks.has("app.mcp_subject_links") && sinks.has("app.mcp_user_consents")).toBe(true);
  }, 60000);
});

it("observes accepted uploads, versions, embedding inputs, notices and jobs before and after a refused edit", async () => {
  const tei = await startTestInference();
  let storage: TestStorage | undefined;
  let fixture: Fixture | undefined;
  try {
    storage = await startTestStorage();
    fixture = await startToolApprovalFixture(undefined, { ...storage.env, OCW_EMBEDDINGS_URL: tei.url });
    const f = fixture;
    const { core, storage: objects } = f.stack.built;
    const writer = core.notices;
    if (!objects || !writer) throw Error("Missing containment fixture service");
    const markers = keysCanaries();
    const channels = ChannelList.parse(await ok(f.sam.request("GET", "/api/v1/channels")));
    const conversation = channels.channels[0]?.id;
    if (!conversation) throw Error("Missing synthetic channel");
    const source = Buffer.from("Ordinary meeting agenda\n", "utf8");
    const id = await uploadAttachment(f.sam, conversation, {
      name: "agenda.txt",
      type: "text/plain",
      bytes: source,
    });
    const key = attachmentKey(f.orgA, conversation, id, "original");
    const head = await objects.head(key);
    expect(head?.size).toBe(source.length);
    const bytes = await objects.rangeGet(key, source.length);
    expect(Buffer.from(bytes).equals(source)).toBe(true);
    const post = await ok(
      f.sam.request("POST", `/api/v1/conversations/${conversation}/messages`, {
        body: "@victor Check the meeting agenda",
        attachmentIds: [id],
      }),
    );
    const url = `/api/v1/messages/${post.id}`;
    await ok(f.sam.request("PATCH", url, { body: "@victor Check the revised agenda" }));
    const notice = await core.db.withTenant({ organizationId: f.orgA, userId: null }, (tx) =>
      writer.write(tx, {
        userId: f.samId,
        kind: "reminder",
        title: composeNoticeTitle("reminder", { name: "Review agenda" }),
      }),
    );
    if (!notice) throw Error("Missing reminder control");
    const view = await ok(f.sam.request("GET", `/api/v1/me/notices/${notice.id}`));
    expect((await f.eve.request("GET", `/api/v1/me/notices/${notice.id}`)).status).toBe(404);
    const blocked = JSON.stringify({ note: `Meeting\n${syntheticFinding()} ${markers.values.hidden}` });
    const denied = await f.sam.request("PATCH", url, { body: blocked });
    expect(denied.status).toBe(400);
    await core.db.withTenant({ organizationId: f.orgA, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "search.sweep", {}),
    );
    expect(await core.jobs.drain("search.sweep")).toBeGreaterThan(0);
    expect(await core.jobs.drain("search.backfill")).toBeGreaterThan(0);
    const before = await inspect(f, markers, [denied.body, view, key, head, bytes]);
    expect(before.has("pgboss.job")).toBe(true);
    expect(await core.jobs.drain("search.document")).toBeGreaterThan(0);
    expect(await core.jobs.drain("search.embed")).toBeGreaterThan(0);
    expect(tei.requests.some((r) => r.body.inputs?.some((text) => text.includes("revised agenda")))).toBe(
      true,
    );
    expect(
      (await f.su.query("select id from app.search_documents where attachment_id=$1", [id])).rowCount,
    ).toBe(1);
    expect(
      (await f.su.query("select id from app.search_chunks where message_id=$1", [post.id])).rowCount,
    ).toBe(1);
    const recipient = NotificationList.parse(
      await ok(f.victor.request("GET", "/api/v1/notifications?filter=mentions")),
    );
    expect(recipient.items.some((n) => n.messageId === post.id)).toBe(true);
    const foreign = NotificationList.parse(
      await ok(f.eve.request("GET", "/api/v1/notifications?filter=mentions")),
    );
    expect(foreign.items.some((n) => n.messageId === post.id)).toBe(false);
    const after = await inspect(f, markers, [tei.requests, recipient, foreign]);
    for (const table of [
      "app.attachments",
      "app.messages",
      "app.message_versions",
      "app.search_documents",
      "app.search_chunks",
      "app.notices",
      "app.notifications",
    ])
      expect(after.has(table), table).toBe(true);
  } finally {
    await stopToolApprovalFixture(fixture);
    await storage?.stop();
    await tei.close();
  }
}, 90000);
