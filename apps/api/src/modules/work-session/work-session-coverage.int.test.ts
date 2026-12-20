import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, Id, WorkHistoryPage, WorkTranscriptPage } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { createPermissionService } from "../organization";
import { sessionFacts } from "./index";

const needle = `sample${randomUUID().replaceAll("-", "")}`;
let logHits = 0;
let requests = 0;
let stack: TestStack;
let host: TestClient;
let db: pg.Client;
let world: Awaited<ReturnType<typeof workSessionCore>>;

beforeAll(async () => {
  stack = await startTestStack({
    env: { LOG_LEVEL: "info", OCW_MODEL_PROVIDER: "mock" },
    logStream: {
      write(line) {
        if (line.includes("/work-sessions/")) requests++;
        if (line.includes(needle)) logHits++;
      },
    },
  });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  host = new TestClient(stack.baseUrl);
  const setup = await host.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Host",
    email: "host@coverage.example.test",
    password: "local-session-fixture",
    orgName: "Assembly",
  });
  expect(setup.status).toBe(200);
  world = await workSessionCore(stack, host, db);
}, 180_000);

afterAll(async () => {
  try {
    await world?.device.close();
  } finally {
    try {
      await db?.end();
    } finally {
      await stack?.stop();
    }
  }
});

const sessions = "/api/v1/work-sessions";
const present = (value: unknown) => JSON.stringify(value).includes(needle);

it("every Work Session route decides its current actor and leaks nothing across tenants", async () => {
  const { requester, teammate, outsider, denied, device, unitId } = world;
  const { id, command } = await world.start();
  device.ack(command.id);
  device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(device);

  const path = `${sessions}/${id}`;
  const edit = await grantSessionActions(host, requester.userId, [G.COMMENT], unitId);
  const follower = teammate.client;
  expect((await follower.request("PUT", `${path}/follow`)).status).toBe(200);
  const comment = { operationId: randomUUID(), text: needle, mentionUserIds: [teammate.userId] };
  const send = (who: TestClient) => who.request("POST", `${path}/comments`, comment);
  const posted = await send(requester.client);
  expect(posted.status).toBe(200);
  const ref = Id.parse(posted.body!.commentId);
  expect(await send(requester.client)).toMatchObject({ status: 200, body: posted.body });

  // This reader is still a participant. A cached success cannot authorize an edit after withdrawal.
  const replay = await subscribeTopic(stack.baseUrl, follower, `ws:${id}`, 0);
  try {
    expect(replay.durable("session.comment").map((event) => event.data)).toMatchObject([
      { commentId: ref, text: needle, sessionId: id, userId: requester.userId },
    ]);
    const page = await follower.request("GET", `${path}/transcript`);
    expect(page.status).toBe(200);
    expect(present(WorkTranscriptPage.parse(page.body))).toBe(true);
    const before = await sessionView(requester.client, id);
    // Unassigned readers keep the legacy control list. Ask the same session resolver as the route.
    const perms = createPermissionService(stack.built.core);
    const canComment = () =>
      stack.built.core.db.withTenant(
        { organizationId: world.organizationId, userId: requester.userId },
        async (tx) => {
          const facts = await sessionFacts(tx, requester.userId, before.session);
          return (await perms.decide(tx, { kind: "user", userId: requester.userId }, G.COMMENT, facts))
            .allowed;
        },
      );
    expect(await canComment()).toBe(true);
    expect((await host.request("DELETE", `/api/v1/permission-rules/${edit.get(G.COMMENT)}`)).status).toBe(
      200,
    );
    const stillReadable = await sessionView(requester.client, id);
    expect(await canComment()).toBe(false);
    expect(stillReadable.session.id).toBe(id);
    expect(stillReadable.viewerCan).toEqual(before.viewerCan);
    expect((await send(requester.client)).status).toBe(403);
    const fresh = await requester.client.request("POST", `${path}/comments`, {
      ...comment,
      operationId: randomUUID(),
    });
    expect(fresh.status).toBe(403);
    for (const other of [denied.client, outsider.client]) {
      const missing = `${sessions}/${randomUUID()}`;
      for (const suffix of ["", "/transcript", "/diff"]) {
        const result = await other.request("GET", path + suffix);
        const unknown = await other.request("GET", missing + suffix);
        expect(unknown.status).toBe(404);
        expect(result.body).toEqual(unknown.body);
        expect(result.status).toBe(404);
        expect(present(result.body)).toBe(false);
      }
      const hidden = await send(other);
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual((await other.request("POST", `${missing}/comments`, comment)).body);
      expect(present(hidden.body)).toBe(false);
      const search = await other.request("GET", `${sessions}/history?q=${needle}`);
      expect(search.status).toBe(200);
      expect(WorkHistoryPage.parse(search.body).items).toEqual([]);
    }
    // Check the committed records as well as the live view. Only the historical session
    // payload carries the text. Audit metadata, notices and queued work carry references.
    const rows = await db.query(
      `select
        (select count(*)::int from app.stream_events where stream_id=$1 and payload::text like $2) as comments,
        (select count(*)::int from app.audit_events where session_id=$3 and action='work_session.commented') as accepted,
        (select count(*)::int from app.audit_events where session_id=$3 and action='authz.denied' and actor_id=$4) as refused,
        (select array_agg(metadata->>'method' order by metadata->>'method')
           from app.audit_events where session_id=$3 and action='authz.denied' and actor_id=$5) as hidden,
        (select count(*)::int from app.audit_events where session_id=$3 and action='authz.denied' and actor_id=$6) as foreign_attempts,
        (select count(*)::int from app.notices where link_ref_id=$3::uuid and source_ref_id=$7 and user_id=$8) as notices,
        exists(select from app.audit_events where metadata::text like $2) or
        exists(select from app.notices n where to_jsonb(n)::text like $2) or
        exists(select from pgboss.job where data::text like $2) as disclosed`,
      [`ws:${id}`, `%${needle}%`, id, requester.userId, denied.userId, outsider.userId, ref, teammate.userId],
    );
    // A real session in the caller's organization leaves a private denial receipt for each
    // read or write. An outsider in another tenant must leave no receipt naming this session.
    expect(rows.rows).toEqual([
      {
        comments: 1,
        accepted: 1,
        refused: 2,
        hidden: ["GET", "GET", "GET", "POST"],
        foreign_attempts: 0,
        notices: 1,
        disclosed: false,
      },
    ]);
    expect(replay.durable("session.comment")).toHaveLength(1);
    expect(requests).toBeGreaterThan(0);
    expect(logHits).toBe(0);
    expect(stack.built.authz.strict).toBe(true);
    expect(stack.built.authz.undecided).toEqual([]);
  } finally {
    replay.close();
  }
}, 60_000);
