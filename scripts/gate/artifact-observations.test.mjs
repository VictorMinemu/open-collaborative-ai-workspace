// node --test scripts/gate/artifact-observations.test.mjs
// No credential, process, service or database is needed for these protocol checks.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { observeArtifact } from "./artifact-observations.mjs";

const counts = {
  kind: "counts",
  sessionId: randomUUID(),
  operationId: randomUUID(),
  transferId: randomUUID(),
  artifactId: randomUUID(),
  ownerId: randomUUID(),
  recipientId: randomUUID(),
};
const transfers = { kind: "transfers", sessionId: counts.sessionId };
const isolate = { kind: "isolate", userId: randomUUID(), tag: randomUUID() };
const release = { ...isolate, kind: "release" };
const expire = {
  kind: "expire",
  admissionId: randomUUID(),
  requesterId: randomUUID(),
  sessionId: randomUUID(),
};
const generations = { kind: "generations", conversationId: randomUUID(), requesterId: expire.requesterId };
const totals = { published: 1, created: 1, shared: 1, audit: 1, unsafe: 0 };
const one = (row) => ({ rowCount: 1, rows: [row] });
const empty = { rowCount: 0, rows: [] };
const refused = { name: "Error", message: "Artifact observation refused" };

// A fresh connected-client double. Record only the normalized statement and
// argument list. A write needs an explicit single-row receipt at every step.
function database(answer = () => undefined) {
  const calls = [];
  const query = async (text, params = []) => {
    const sql = text.replace(/\s+/gu, " ").trim().toLowerCase();
    calls.push({ sql, params });
    const result = answer(sql, params);
    if (result !== undefined) return result;
    if (sql.includes("current_database()")) return one({ valid: true });
    if (sql === "commit") return { ...empty, command: "COMMIT" };
    if (/^(?:begin|set local|rollback)\b/u.test(sql)) return empty;
    if (sql.includes(" as published")) return one({ ...totals });
    if (sql.includes(" as count")) return one({ count: 0 });
    if (sql.startsWith("select ")) return one({ valid: true });
    return { rowCount: 1, rows: [] };
  };
  return {
    host: "127.0.0.1",
    database: "ocw_e2e",
    connection: { stream: { remoteAddress: "127.0.0.1" } },
    calls,
    query,
  };
}
const statements = (db) => db.calls.map(({ sql }) => sql);
function bounded(db, readOnly = false) {
  const sql = statements(db);
  assert.match(sql[0], readOnly ? /^begin .*read only$/u : /^begin .*serializable/u);
  for (const limit of ["transaction_timeout", "statement_timeout", "lock_timeout"])
    assert.ok(sql.some((s) => s.startsWith(`set local ${limit} `)));
  assert.ok(sql.some((s) => s.includes("current_database()") && s.includes("'ocw_e2e'")));
  assert.equal(sql.at(-1), "commit");
  for (const { sql, params } of db.calls)
    for (const value of params) assert.ok(typeof value === "string" && !sql.includes(value));
}

test("refuses unknown fields, non-canonical identifiers and aliased actors before database access", async () => {
  const get = Object.defineProperty({ ...isolate }, "tag", {
    get() {
      throw new Error("unexpected accessor");
    },
  });
  for (const bad of [
    undefined,
    null,
    [],
    { kind: "unknown" },
    get,
    Object.create(isolate),
    { ...counts, recipientId: counts.ownerId },
    { ...isolate, userId: isolate.tag },
    ...[counts, transfers, generations, isolate, release, expire].flatMap((input) => [
      { ...input, sql: "unexpected" },
      { ...input, [Symbol("private")]: true },
      ...Object.keys(input)
        .filter((key) => key !== "kind")
        .flatMap((key) => [
          { ...input, [key]: "not-an-id" },
          { ...input, [key]: undefined },
          { ...input, [key]: [input[key]] },
          { ...input, [key]: `${input[key]}\n` },
          { ...input, [key]: "00000000-0000-0000-0000-000000000000" },
        ]),
    ]),
  ]) {
    const db = database();
    await assert.rejects(observeArtifact(db, bad), refused);
    assert.equal(db.calls.length, 0);
  }
});
test("rejects other databases, destinations and a different live database before inspecting any tenant", async () => {
  for (const change of [
    { host: "database.invalid" },
    { host: "::1" },
    { connection: { stream: {} } },
    { host: "/tmp/postgres" },
    { database: "elsewhere" },
    { connection: { stream: { remoteAddress: "192.0.2.1" } } },
  ]) {
    const db = Object.assign(database(), change);
    await assert.rejects(observeArtifact(db, isolate), refused);
    assert.equal(db.calls.length, 0);
  }
  const db = database((sql) => (sql.includes("current_database()") ? one({ valid: false }) : undefined));
  await assert.rejects(observeArtifact(db, isolate), refused);
  assert.equal(statements(db).at(-1), "rollback");
  assert.ok(statements(db).every((s) => !s.includes("app.") && !s.includes("auth.")));
});
test("binds all six identifiers to the immutable publication and counts exact projections in one read", async () => {
  const db = database();
  assert.deepEqual(await observeArtifact(db, counts), totals);
  bounded(db, true);
  const reads = db.calls.filter(({ sql }) => sql.includes("app."));
  assert.equal(reads.length, 1);
  const [{ sql, params }] = reads;
  assert.deepEqual(params, Object.values(counts).slice(1));
  for (const guard of [
    "app.session_artifact_transfers",
    "app.session_artifacts",
    "auth.instance_setup",
    "app.stream_events",
    "app.audit_events",
    "'artifact.created'",
    "as reader_creation",
    "abs(reader_created-1)",
    "reader_creation is not true",
    "'file.shared'",
    "'work_session.artifact_published'",
    "jsonb_build_object(",
    "'success'",
    "'published'",
    "'accepted'",
    "'verified'",
    "'user:'",
    "actor_user_id",
    "device_id",
    "operation_id",
    "recipient_ids",
    "'transferid'",
    "'userid'",
    "is not true",
    "greatest(",
    " as unsafe",
  ])
    assert.ok(sql.includes(guard), guard);
  assert.doesNotMatch(sql, /\b(?:filename|selection|manifest|insert|delete|update|truncate)\b/u);
  const duplicates = { ...totals, shared: 2, unsafe: 3 };
  const second = database((s) => (s.includes("app.stream_events") ? one(duplicates) : undefined));
  assert.deepEqual(await observeArtifact(second, counts), duplicates);
});
test("counts every transfer for one session in the initial tenant without a status filter", async () => {
  const db = Object.assign(database(), { host: "localhost" });
  assert.deepEqual(await observeArtifact(db, transfers), { count: 0 });
  bounded(db, true);
  const { sql, params } = db.calls.find((entry) => entry.sql.includes("app.session_artifact_transfers"));
  assert.deepEqual(params, [transfers.sessionId]);
  assert.ok(sql.includes("auth.instance_setup") && sql.includes("work_session_id"));
  assert.doesNotMatch(sql, /\bstatus\b/u);
});
test("rejects malformed or excessive output and masks both driver and rollback failures", async () => {
  for (const value of ["1", -1, 2.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined, null]) {
    const db = database((s) =>
      s.includes("app.stream_events") ? one({ ...totals, audit: value }) : undefined,
    );
    await assert.rejects(observeArtifact(db, counts), refused);
    assert.equal(statements(db).at(-1), "rollback");
  }
  for (const malformed of [
    empty,
    one({ count: 1, details: "private" }),
    { rowCount: 2, rows: [{ count: 1 }, { count: 2 }] },
  ]) {
    const db = database((s) => (s.includes("app.session_artifact_transfers") ? malformed : undefined));
    await assert.rejects(observeArtifact(db, transfers), refused);
    assert.equal(statements(db).at(-1), "rollback");
  }
  const db = database((s) => {
    if (s.includes("app.") || s === "rollback") throw new Error("private driver detail");
  });
  await assert.rejects(observeArtifact(db, counts), refused);
  assert.equal(statements(db).at(-1), "rollback");
});
test("the checked synthetic member can only move into its own unprivileged tenant", async () => {
  const db = database();
  const request = { ...isolate };
  const result = observeArtifact(db, request);
  request.tag = randomUUID();
  assert.deepEqual(await result, { ok: true });
  bounded(db);
  const all = statements(db).join(" ");
  for (const guard of [
    "auth.invitation",
    "auth.instance_setup",
    "redeemed_by",
    "inviter_id",
    "'developer'",
    "'accepted'",
    "'access-'",
    "'@ocw.test'",
    "auth.session",
    "'user.signed_up'",
    "'user.signed_out'",
    "a.action not in",
    "a.actor_id",
    "app.permission_rules",
    "app.unit_memberships",
    "'invitation.accepted'",
    "deactivated_at",
    "for update",
    "insert into auth.organization",
    "auth.member",
    "app.org_members",
    "'standard'",
    "'member'",
  ])
    assert.ok(all.includes(guard), guard);
  for (const { params } of db.calls.filter(({ sql }) => sql.includes("auth.") || sql.includes("app.")))
    assert.deepEqual(params, [isolate.userId, isolate.tag]);
  assert.doesNotMatch(all, /\b(?:update|insert into|delete from) auth\.(?:session|"user"|account)\b/u);
  assert.doesNotMatch(all, /set role\s*=\s*'(?:owner|admin)'/u);
});
test("release verifies the same synthetic identity, exclusivity and original inviter before removing its tenant", async () => {
  const db = database();
  assert.deepEqual(await observeArtifact(db, release), { ok: true });
  bounded(db);
  const all = statements(db).join(" ");
  for (const guard of [
    "auth.member",
    "app.org_members",
    "auth.invitation",
    "auth.session",
    "auth.instance_setup",
    "for update",
    "'standard'",
    "'access-'",
    "'@ocw.test'",
    "delete from auth.organization",
    "slug",
    "metadata",
  ])
    assert.ok(all.includes(guard), guard);
  assert.doesNotMatch(all, /\b(?:insert into|update auth|update app|delete from (?!auth.organization))\b/u);
});
test("never changes any other field when expiring the matching pending AI chat draft", async () => {
  const db = database();
  assert.deepEqual(await observeArtifact(db, expire), { ok: true });
  bounded(db);
  const writes = db.calls.filter(({ sql }) => sql.includes("update app."));
  assert.equal(writes.length, 1);
  const [{ sql, params }] = writes;
  assert.deepEqual(params, [expire.admissionId, expire.requesterId, expire.sessionId]);
  for (const guard of [
    "app.work_session_admissions",
    "app.work_launch_reviews",
    "auth.instance_setup",
    "'ai_chat'",
    "'pending'",
    "revision",
    "operation_id",
    "reviewid",
    "confirmed",
    "fingerprint",
    "expires_at",
    "clock_timestamp()",
    "alex-",
    "ocw",
    "i.inviter_id=s.redeemed_by",
    "i.role='developer'",
    "m.role='developer'",
    "a.state='pending'",
    "r.state='pending'",
    "a.expires_at=r.expires_at",
    "a.expires_at>clock_timestamp()",
    "a.intent->'origin'",
    "a.requester_id=$2::uuid",
    "a.session_id=$3::uuid",
    "a.id=$1::uuid",
    "a.revision=1",
    "a.owner_user_id<>a.requester_id",
  ])
    assert.ok(sql.includes(guard), guard);
  assert.match(sql, /set expires_at\s*=\s*clock_timestamp\(\)\s*-\s*interval '1 second' from /u);
  assert.doesNotMatch(sql, /set (?:revision|state|intent|updated_at)\b/u);
});
test("rolls back every missing, ambiguous or refused fixture operation without returning details", async () => {
  for (const input of [isolate, release, expire]) {
    const good = database();
    await observeArtifact(good, input);
    for (const { sql } of good.calls.filter(({ sql }) => sql.includes("auth.") || sql.includes("app."))) {
      for (const rowCount of [0, 2]) {
        const db = database((s) => (s === sql ? { rowCount, rows: [] } : undefined));
        await assert.rejects(observeArtifact(db, input), refused);
        assert.equal(statements(db).at(-1), "rollback");
        assert.ok(!statements(db).includes("commit"));
      }
    }
  }
});

test("requires affirmative locked identity and tenant checks on the signed-out fixture before deletion", async () => {
  for (const table of ['auth."user"', "auth.organization"]) {
    const db = database((sql) =>
      sql.startsWith("select ") && sql.includes(table) ? one({ valid: false }) : undefined,
    );
    await assert.rejects(observeArtifact(db, release), refused);
    assert.equal(statements(db).at(-1), "rollback");
    assert.equal(
      statements(db).some((s) => s.startsWith("delete ")),
      false,
    );
  }
});

test("retains the destination guard for both numeric loopback spellings of localhost", async () => {
  for (const remoteAddress of ["::1", "::ffff:127.0.0.1"]) {
    const db = Object.assign(database(), { host: "localhost", connection: { stream: { remoteAddress } } });
    assert.deepEqual(await observeArtifact(db, transfers), { count: 0 });
    bounded(db, true);
  }
});

test("an aborted commit cannot yield a successful observation or fixture receipt", async () => {
  for (const input of [counts, transfers, generations, isolate, release, expire]) {
    const db = database((s) => (s === "commit" ? { ...empty, command: "ROLLBACK" } : undefined));
    await assert.rejects(observeArtifact(db, input), refused);
    assert.equal(statements(db).at(-1), "rollback");
  }
});

test("counts all generations of one verified synthetic AI conversation, including failed and other users' turns", async () => {
  for (const count of [0, 2]) {
    const db = database((sql) => (sql.includes("app.ai_generations") ? one({ count }) : undefined));
    assert.deepEqual(await observeArtifact(db, generations), { count });
    bounded(db, true);
    const reads = db.calls.filter(({ sql }) => sql.includes("app."));
    assert.equal(reads.length, 1);
    const [{ sql, params }] = reads;
    assert.deepEqual(params, [generations.conversationId, generations.requesterId]);
    for (const guard of [
      "app.ai_chats",
      "app.conversations",
      "auth.instance_setup",
      "app.org_members",
      "auth.invitation",
      "alex-",
      "i.inviter_id=s.redeemed_by",
      "u.id=$2::uuid",
      "c.kind='ai_chat'",
      "c.id=$1::uuid",
      "actor.id=h.owner_user_id",
      "actor.organization_id=h.organization_id",
      "g.organization_id=c.organization_id",
      "g.conversation_id=c.id",
      "count(*)::int",
      " as count",
    ])
      assert.ok(sql.includes(guard), guard);
    assert.doesNotMatch(
      sql,
      /\b(?:requester_user_id|partial_text|backend|model_id|provider|update|insert|delete)\b|g[.]status/u,
    );
  }
});

test("an unknown AI conversation or ineligible actor cannot be counted as zero generations", async () => {
  const db = database((sql) => (sql.includes("app.ai_generations") ? empty : undefined));
  await assert.rejects(observeArtifact(db, generations), refused);
  assert.equal(statements(db).at(-1), "rollback");
});

// The launcher's test double only accepts the same narrow inspect projection
// as the production path. No engine, URL or credentials come from a worker.
const chat = { kind: "chat", conversationId: randomUUID(), ownerId: randomUUID(), viewerId: randomUUID() };
const measured = { generations: 3, queued: 0, usage: 4 };
function rehearsal(answer) {
  const project = "ocw-gate-fixture";
  const state = { project, service: "postgres", address: "127.0.0.1", port: 3402, id: "c".repeat(64) };
  const clients = [];
  const ctx = {
    project,
    ports: { postgres: 3402, proxyHttps: 3443 },
    urls: { public: "https://localhost:3443" },
    env: {
      COMPOSE_PROJECT_NAME: project,
      OCW_MODEL_PROVIDER: "mock",
      OCW_PUBLISH_ADDRESS: "127.0.0.1",
      OCW_POSTGRES_PORT: "3402",
      POSTGRES_PASSWORD: "ephemeral-test",
    },
    compose(args) {
      assert.deepEqual(args, ["ps", "--status", "running", "-q", "postgres"]);
      return { stdout: state.id };
    },
    docker(args) {
      assert.equal(args.at(-1), state.id);
      assert.match(args[2], /NetworkSettings.Ports/u);
      assert.ok(!args[2].includes(".Env"));
      return {
        stdout: `${state.project} ${state.service} ${JSON.stringify([{ HostIp: state.address, HostPort: String(state.port) }])}`,
      };
    },
  };
  class Client {
    constructor(opts) {
      assert.equal(opts.user, "postgres");
      assert.equal(opts.host, "127.0.0.1");
      assert.equal(opts.port, 3402);
      assert.equal(opts.database, "ocw");
      assert.equal(opts.password, ctx.env.POSTGRES_PASSWORD);
      Object.assign(
        this,
        database((sql) => answer?.(sql) ?? (sql.includes("app.ai_generations") ? one(measured) : undefined)),
      );
      this.database = opts.database;
      this.port = opts.port;
      this.connection.stream.remotePort = opts.port;
      clients.push(this);
    }
    async connect() {
      this.connected = true;
    }
    async end() {
      this.closed = true;
    }
  }
  return { ctx, Client, state, clients };
}

test("restricts the Compose observer to two read-only queries on the original loopback project", async () => {
  const { composeArtifactObserver } = await import("./artifact-observations.mjs");
  const { ctx, Client, clients } = rehearsal();
  const observe = composeArtifactObserver(ctx, Client);
  for (const denied of [
    isolate,
    release,
    expire,
    transfers,
    generations,
    { ...chat, viewerId: chat.ownerId },
    { ...counts, project: "foreign" },
  ])
    await assert.rejects(observe(denied), refused);
  assert.equal(clients.length, 0);
  await assert.rejects(observeArtifact(database(), chat), refused);
  assert.deepEqual(await observe(counts), totals);
  assert.deepEqual(await observe(chat), measured);
  assert.equal(clients.length, 2);
  for (const client of clients) {
    assert.ok(client.connected && client.closed);
    assert.match(statements(client)[0], /read only$/u);
    assert.equal(statements(client).at(-1), "commit");
    assert.ok(
      statements(client).some(
        (s) => s.includes("current_database()") && s.includes("'ocw'") && s.includes("inet_server_port()"),
      ),
    );
  }
  const { sql, params } = clients[1].calls.find((c) => c.sql.includes("app.ai_generations"));
  assert.deepEqual(params, [chat.conversationId, chat.ownerId, chat.viewerId]);
  for (const guard of [
    "auth.instance_setup",
    "s.redeemed_by",
    "app.ai_chats",
    "app.ai_generations",
    "app.ai_usage_records",
    "app.ai_message_context",
    "app.messages",
    "app.org_members",
    "owner_user_id",
    "'alex@ocw.test'",
    "author_id",
    "answered_by_generation_id is null",
    "skip_reason is null",
    "deleted_at is null",
    "addressed",
    " as queued",
    " as usage",
  ])
    assert.ok(sql.includes(guard), guard);
  assert.doesNotMatch(sql, /\b(?:partial_text|backend|model_id|body|token|password|update|insert|delete)\b/u);
});

test("refuses a foreign project, substituted container, wrong port, wrong database or extra counts", async () => {
  const { composeArtifactObserver } = await import("./artifact-observations.mjs");
  for (const change of [
    { project: "ocw-gate-other" },
    { service: "other" },
    { address: "0.0.0.0" },
    { port: 5402 },
    { id: "d".repeat(64) },
  ]) {
    const { ctx, Client, clients, state } = rehearsal();
    const observe = composeArtifactObserver(ctx, Client);
    Object.assign(state, change);
    await assert.rejects(observe(chat), refused);
    assert.equal(clients.length, 0);
  }
  for (const change of [
    { OCW_PUBLISH_ADDRESS: "0.0.0.0" },
    { OCW_POSTGRES_PORT: "5432" },
    { COMPOSE_PROJECT_NAME: "ocw-demo" },
    { OCW_MODEL_PROVIDER: "live" },
  ]) {
    const { ctx, Client } = rehearsal();
    Object.assign(ctx.env, change);
    assert.throws(() => composeArtifactObserver(ctx, Client), refused);
  }
  for (const answer of [
    (s) => (s.includes("current_database()") ? one({ valid: false }) : undefined),
    (s) => (s.includes("app.ai_generations") ? empty : undefined),
    (s) => (s.includes("app.ai_generations") ? one({ ...measured, other: 2 }) : undefined),
  ]) {
    const { ctx, Client, clients } = rehearsal(answer);
    await assert.rejects(composeArtifactObserver(ctx, Client)(chat), refused);
    assert.equal(clients.length, 1);
    assert.ok(clients[0].closed);
    assert.equal(statements(clients[0]).at(-1), "rollback");
  }
});
