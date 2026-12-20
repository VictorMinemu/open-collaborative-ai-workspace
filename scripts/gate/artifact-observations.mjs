// Launcher-side only. The caller owns a fresh connected client for its isolated
// rehearsal project. Never pass the connection or database rows to the runner.
const ids = {
  counts: ["sessionId", "operationId", "transferId", "artifactId", "ownerId", "recipientId"],
  chat: ["conversationId", "ownerId", "viewerId"],
  transfers: ["sessionId"],
  generations: ["conversationId", "requesterId"],
  isolate: ["userId", "tag"],
  release: ["userId", "tag"],
  expire: ["admissionId", "requesterId", "sessionId"],
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function requireMatch(condition) {
  if (!condition) throw new Error("Artifact observation refused");
}

function request(input) {
  requireMatch(input && Object.getPrototypeOf(input) === Object.prototype);
  const fields = Object.getOwnPropertyDescriptors(input);
  const kind = fields.kind?.value;
  requireMatch(typeof kind === "string" && Object.hasOwn(ids, kind) && fields.kind.enumerable);
  requireMatch(Reflect.ownKeys(fields).length === ids[kind].length + 1);
  const args = ids[kind].map((key) => {
    const field = fields[key];
    const id = field?.value;
    requireMatch(field?.enumerable && typeof id === "string" && id.length === 36 && uuid.test(id));
    return id;
  });
  if (kind === "counts") requireMatch(args[4] !== args[5]);
  if (kind === "chat") requireMatch(args[1] !== args[2]);
  if (kind === "isolate" || kind === "release") requireMatch(args[0] !== args[1]);
  return { kind, args };
}

function single(result) {
  requireMatch(result.rowCount === 1 && result.rows.length === 1);
  return result.rows[0];
}

function numbers(result, keys) {
  const row = single(result);
  requireMatch(Reflect.ownKeys(row).length === keys.length);
  return Object.fromEntries(
    keys.map((key) => {
      const value = row[key];
      requireMatch(Object.hasOwn(row, key) && Number.isSafeInteger(value) && value >= 0);
      return [key, value];
    }),
  );
}

const transferCount = `
  select count(*)::int as count
  from app.session_artifact_transfers t
  join auth.instance_setup s on s.singleton and s.organization_id=t.organization_id
  where t.work_session_id=$1::uuid`;

// Match candidates by artifact or transfer before checking their destinations.
// One publication produces one creator receipt and exactly one matching
// private creation for the approved reader, as well as their share.
// A misplaced event, an expanded payload or a second exact copy is unsafe.
const publicationCounts = `
  with publication as (
    select t.organization_id, t.work_session_id, t.artifact_id, t.id as transfer_id,
           t.actor_id, t.device_id, t.recipient_ids
    from app.session_artifact_transfers t
    join auth.instance_setup s on s.singleton and s.organization_id=t.organization_id
    join app.session_artifacts p on
      (p.organization_id,p.work_session_id,p.transfer_id,p.actor_id,p.id,p.version)=
      (t.organization_id,t.work_session_id,t.id,t.actor_id,t.artifact_id,t.version)
    where t.work_session_id=$1::uuid and t.operation_id=$2::uuid
      and t.id=$3::uuid and t.artifact_id=$4::uuid and t.actor_id=$5::uuid
      and t.command_id=t.id and t.status='published' and t.attempt_state='complete'
      and t.verification='verified' and t.ack='accepted' and t.ack_receipt_id=t.receipt_id
  ), projections as (
    select e.organization_id=p.organization_id and e.actor_user_id=p.actor_id
           and e.type='artifact.created' and e.stream_id='user:'||p.actor_id::text
           and e.payload=jsonb_build_object('type','artifact.created',
             'sessionId',p.work_session_id,'artifactId',p.artifact_id) as exact_create,
           e.organization_id=p.organization_id and e.actor_user_id=p.actor_id
           and e.type='artifact.created' and e.stream_id='user:'||$6::uuid::text
           and e.payload=jsonb_build_object('type','artifact.created',
             'sessionId',p.work_session_id,'artifactId',p.artifact_id) as reader_creation,
           e.organization_id=p.organization_id and e.actor_user_id=p.actor_id
           and e.type='file.shared' and e.stream_id='user:'||$6::uuid::text
           and e.payload=jsonb_build_object('type','file.shared','sessionId',p.work_session_id,
             'userId',$6::uuid,'fileId',p.artifact_id) as exact_share
    from app.stream_events e cross join publication p
    where (e.type in ('artifact.created','file.shared')
           or e.payload->>'type' in ('artifact.created','file.shared'))
      and (e.payload->>'artifactId'=p.artifact_id::text or e.payload->>'fileId'=p.artifact_id::text
           or e.payload->>'transferId'=p.transfer_id::text
           or (e.payload->>'sessionId'=p.work_session_id::text
               and coalesce(e.payload->>'artifactId',e.payload->>'fileId') is null))
  ), audits as (
    select a.organization_id=p.organization_id and a.actor_kind='user'
           and a.actor_id=p.actor_id and a.user_id=p.actor_id and a.agent_id is null
           and a.device_id=p.device_id and a.session_id=p.work_session_id::text
           and a.resource_type='session_artifact' and a.resource_id=p.artifact_id::text
           and a.result='success' and a.metadata=jsonb_build_object('transferId',p.transfer_id) as exact_audit
    from app.audit_events a cross join publication p
    where a.action='work_session.artifact_published'
      and (a.resource_id=p.artifact_id::text or a.metadata->>'transferId'=p.transfer_id::text)
  ), events as (
    select count(*) filter (where exact_create)::int as created,
           count(*) filter (where exact_share)::int as shared,
           count(*) filter (where reader_creation)::int as reader_created,
           count(*) filter (where exact_create is not true and reader_creation is not true
                            and exact_share is not true) as wrong_events
    from projections
  ), records as (
    select count(*) filter (where exact_audit)::int as audit,
           count(*) filter (where exact_audit is not true) as wrong_records
    from audits
  )
  select (select count(*)::int from publication) as published, created, shared, audit,
         (wrong_events + wrong_records + abs(reader_created-1) + greatest(created-1,0) + greatest(shared-1,0)
          + greatest(audit-1,0) + (select count(*) from publication
                                 where recipient_ids is distinct from array[$6::uuid]))::int as unsafe
  from events cross join records`;

// Both operations require the same accepted invitation and a signed-out
// disposable identity. Lock the user and both directory rows before any write.
const invitee = `
  select true as valid
  from auth."user" u
  join auth.invitation i on i.email=u.email
  join auth.instance_setup s on s.singleton and s.organization_id=i.organization_id
    and s.redeemed_by=i.inviter_id
  join app.org_members admin on admin.organization_id=s.organization_id
    and admin.user_id=s.redeemed_by and admin.role='admin' and admin.deactivated_at is null
  join auth.member m on m.user_id=u.id
  join app.org_members v on v.user_id=u.id and v.organization_id=m.organization_id
  where u.id=$1::uuid and u.email='access-'||$2::uuid::text||'@ocw.test'
    and u.id<>s.redeemed_by and s.organization_id<>$2::uuid
    and u.created_at>=clock_timestamp()-interval '1 hour'
    and i.status='accepted' and i.role='developer' and i.team_id is null
    and m.role='member' and v.email=u.email and v.display_name=u.name and v.deactivated_at is null
    and not exists (select from auth.session where user_id=u.id)
    and not exists (select from auth.member where user_id=u.id and id<>m.id)
    and not exists (select from app.org_members where user_id=u.id and id<>v.id)
    and not exists (select from app.unit_memberships where user_id=u.id)
    and not exists (select from app.permission_rules where subject_kind='user' and subject_id=u.id::text)
    and exists (
      select from app.audit_events a where a.organization_id=s.organization_id
        and a.action='invitation.accepted' and a.resource_type='invitation'
        and a.resource_id=i.id::text and a.actor_id=u.id and a.user_id=u.id
        and a.result='success' and a.metadata=jsonb_build_object('role','developer'))
  for update of u,i,m,v`;

const isolate = [
  `insert into auth.organization (id,name,slug,metadata)
   select $2::uuid,'Artifact rehearsal','access-'||$2::uuid::text,
          jsonb_build_object('fixture','artifact-rehearsal','userId',$1::uuid)::text
   from auth.instance_setup s
   join auth.member m on m.organization_id=s.organization_id and m.user_id=$1::uuid
   join app.org_members v on v.organization_id=s.organization_id and v.user_id=m.user_id
   where s.singleton and m.role='member' and v.role='developer'
     and v.email='access-'||$2::uuid::text||'@ocw.test' and v.deactivated_at is null
     and not exists (select from app.audit_events a where a.actor_id=$1::uuid
       and a.action not in ('user.signed_up','user.signed_out','invitation.accepted'))`,
  `update auth.member m set organization_id=$2::uuid
   from auth.instance_setup s
   where s.singleton and m.organization_id=s.organization_id and m.user_id=$1::uuid and m.role='member'`,
  `update app.org_members v set organization_id=$2::uuid, role='standard'
   from auth.instance_setup s
   where s.singleton and v.organization_id=s.organization_id and v.user_id=$1::uuid
     and v.role='developer' and v.email='access-'||$2::uuid::text||'@ocw.test' and v.deactivated_at is null`,
];

// Only the exact fixture can be removed, with its one membership in each
// directory. The ephemeral project owns disposal of the signed-out account.
const ownedTenant = `select true as valid from auth.organization o
   join auth.member m on m.organization_id=o.id and m.user_id=$1::uuid
   join app.org_members v on v.organization_id=o.id and v.user_id=m.user_id
   where o.id=$2::uuid and o.name='Artifact rehearsal' and o.slug='access-'||$2::uuid::text
     and o.metadata=jsonb_build_object('fixture','artifact-rehearsal','userId',$1::uuid)::text
     and m.role='member' and v.role='standard' and v.email='access-'||$2::uuid::text||'@ocw.test'
   for update of o`;
const release = `delete from auth.organization o
   where o.id=$2::uuid and o.slug='access-'||$2::uuid::text
     and o.metadata=jsonb_build_object('fixture','artifact-rehearsal','userId',$1::uuid)::text
     and not exists (select from auth.member where organization_id=o.id and user_id<>$1::uuid)
     and not exists (select from app.org_members where organization_id=o.id and user_id<>$1::uuid)
     and not exists (select from auth.invitation where organization_id=o.id)
     and not exists (select from auth.session where active_organization_id=o.id)`;

// Both AI probes are restricted to the specific synthetic requester. An
// ineligible requester must yield no row, even if the generation count is zero.
const requester = `
  select s.organization_id,u.id from auth."user" u
  join auth.instance_setup s on s.singleton and s.redeemed_by<>u.id
  join app.org_members m on m.organization_id=s.organization_id and m.user_id=u.id
  where u.id=$2::uuid and u.email ~ '^alex-[0-9a-f]{8}-[0-9a-f]@ocw[.]test$'
    and m.email=u.email and m.role='developer' and m.deactivated_at is null
    and exists (select from auth.invitation i where i.organization_id=s.organization_id
      and i.inviter_id=s.redeemed_by and i.email=u.email and i.status='accepted' and i.role='developer')`;

// All generation and usage rows count. The waiting queue is derived by the
// same predicate as pendingRows in the API. Neither a missing chat nor a
// replacement participant can be represented as an empty result.
const composeChatCounts = `
  select (select count(*)::int from app.ai_generations g
          where g.organization_id=c.organization_id and g.conversation_id=c.id) as generations,
         (select count(*)::int from app.ai_usage_records u
          where u.organization_id=c.organization_id and u.conversation_id=c.id) as usage,
         (select count(*)::int from app.ai_message_context q
          join app.messages m on m.organization_id=q.organization_id and m.id=q.message_id
          where q.organization_id=c.organization_id and q.conversation_id=c.id
            and q.author_kind='user' and q.addressed and q.answered_by_generation_id is null
            and q.skip_reason is null and m.deleted_at is null and m.author_id is not null) as queued
  from app.conversations c
  join auth.instance_setup s on s.singleton and s.organization_id=c.organization_id
  join app.ai_chats h on h.organization_id=c.organization_id and h.conversation_id=c.id
  join app.org_members v on v.organization_id=c.organization_id and v.user_id=$3::uuid
  where c.id=$1::uuid and c.kind='ai_chat' and c.archived_at is null
    and h.owner_user_id=s.redeemed_by and s.redeemed_by=$2::uuid
    and v.email='alex@ocw.test' and v.role='developer' and v.deactivated_at is null
    and exists (select from app.messages m where m.organization_id=c.organization_id
                and m.conversation_id=c.id and m.author_id=v.user_id and m.deleted_at is null)`;

const generationCount = `
  with actor as (${requester})
  select (select count(*)::int from app.ai_generations g
          where g.organization_id=c.organization_id and g.conversation_id=c.id) as count
  from app.conversations c
  join app.ai_chats h on h.organization_id=c.organization_id and h.conversation_id=c.id
  join actor on actor.organization_id=h.organization_id and actor.id=h.owner_user_id
  where c.id=$1::uuid and c.kind='ai_chat' and c.archived_at is null`;

// As in chat-admission.int.test.ts only move the deadline. The real API
// must still decide the transition and erase the protected review itself.
const expire = `
  with actor as (${requester})
  update app.work_session_admissions a
  set expires_at=clock_timestamp()-interval '1 second'
  from app.work_launch_reviews r
  join actor on actor.organization_id=r.organization_id and actor.id=r.requester_id
  where a.id=$1::uuid and a.requester_id=$2::uuid and a.session_id=$3::uuid
    and a.owner_user_id<>a.requester_id
    and a.state='pending' and a.revision=1 and a.decided_at is null and a.decided_by is null
    and a.activated_session_id is null and a.first_prompt_id is not null and a.grant_id is null
    and a.created_at=r.created_at and a.expires_at=r.expires_at and a.expires_at>clock_timestamp()
    and r.state='pending' and r.closed_at is null and r.protected_input is not null
    and r.source_kind='ai_chat' and a.client_kind='web' and r.client_kind='web'
    and (a.organization_id,a.operation_id,a.requester_id,a.session_id,a.project_id,a.device_id,a.runtime,a.key_generation)=
        (r.organization_id,r.operation_id,r.requester_id,r.session_id,r.project_id,r.device_id,r.runtime,r.host_generation)
    and a.intent->'prompt'='true'::jsonb
    and a.intent->'origin'=jsonb_build_object('operationId',r.operation_id,'reviewId',r.id,
      'revision',r.revision,'fingerprint',r.fingerprint,'confirmed',true)`;

async function execute(client, kind, args) {
  if (kind === "counts") {
    return numbers(await client.query(publicationCounts, args), [
      "published",
      "created",
      "shared",
      "audit",
      "unsafe",
    ]);
  }
  if (kind === "chat")
    return numbers(await client.query(composeChatCounts, args), ["generations", "usage", "queued"]);
  if (kind === "transfers") {
    return numbers(await client.query(transferCount, args), ["count"]);
  }
  if (kind === "generations") {
    return numbers(await client.query(generationCount, args), ["count"]);
  }
  if (kind === "expire") {
    requireMatch((await client.query(expire, args)).rowCount === 1);
  } else {
    requireMatch(single(await client.query(invitee, args)).valid === true);
    if (kind === "release") {
      requireMatch(single(await client.query(ownedTenant, args)).valid === true);
      requireMatch((await client.query(release, args)).rowCount === 1);
    } else {
      for (const sql of isolate) requireMatch((await client.query(sql, args)).rowCount === 1);
    }
  }
  return { ok: true };
}

export async function observeArtifact(client, input) {
  try {
    const { kind, args } = request(input);
    requireMatch(client.database === "ocw_e2e" && ["127.0.0.1", "localhost"].includes(client.host));
    requireMatch(["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(client.connection?.stream?.remoteAddress));
    requireMatch(kind !== "chat");
    return await transaction(client, kind, args, false);
  } catch {
    throw new Error("Artifact observation refused");
  }
}

// The controller supplies the already-claimed stack and the installed pg.Client
// constructor. A Compose worker cannot select a host, database or mutation.
function postgresContainer(ctx) {
  const port = ctx.ports.postgres;
  requireMatch(
    /^ocw-gate-[a-z0-9][a-z0-9-]*$/u.test(ctx.project) &&
      ctx.project === ctx.env.COMPOSE_PROJECT_NAME &&
      ctx.env.OCW_PUBLISH_ADDRESS === "127.0.0.1" &&
      ctx.env.OCW_MODEL_PROVIDER === "mock" &&
      Number.isInteger(port) &&
      port > 1024 &&
      port <= 65002 &&
      port % 100 === 2 &&
      ctx.ports.proxyHttps === port + 41 &&
      ctx.urls.public === `https://localhost:${port + 41}` &&
      ctx.env.OCW_POSTGRES_PORT === String(port) &&
      ctx.env.POSTGRES_PASSWORD?.trim(),
  );
  const options = { check: true, timeoutMs: 3000 };
  const id = ctx.compose(["ps", "--status", "running", "-q", "postgres"], options).stdout.trim();
  requireMatch(/^[0-9a-f]{64}$/u.test(id));
  const format =
    '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{json (index .NetworkSettings.Ports "5432/tcp")}}';
  const result = ctx.docker(["inspect", "--format", format, id], options).stdout.trim();
  const mapping = JSON.stringify([{ HostIp: "127.0.0.1", HostPort: String(port) }]);
  requireMatch(result === `${ctx.project} postgres ${mapping}`);
  return id;
}

export function composeArtifactObserver(ctx, Client) {
  const container = postgresContainer(ctx);
  const port = ctx.ports.postgres;
  return async (input) => {
    try {
      const { kind, args } = request(input);
      requireMatch((kind === "counts" || kind === "chat") && postgresContainer(ctx) === container);
      const client = new Client({
        host: "127.0.0.1",
        port,
        database: "ocw",
        user: "postgres",
        password: ctx.env.POSTGRES_PASSWORD,
        connectionTimeoutMillis: 3000,
        statement_timeout: 3000,
      });
      try {
        await client.connect();
        requireMatch(
          client.database === "ocw" &&
            client.host === "127.0.0.1" &&
            client.port === port &&
            client.connection?.stream?.remoteAddress === "127.0.0.1" &&
            client.connection?.stream?.remotePort === port &&
            postgresContainer(ctx) === container,
        );
        return await transaction(client, kind, args, true);
      } finally {
        await client.end();
      }
    } catch {
      throw new Error("Artifact observation refused");
    }
  };
}

async function transaction(client, kind, args, compose) {
  let active = false;
  try {
    await client.query(
      compose || kind === "counts" || kind === "transfers" || kind === "generations"
        ? "begin isolation level repeatable read read only"
        : "begin isolation level serializable read write",
    );
    active = true;
    await client.query("set local transaction_timeout = '8s'");
    await client.query("set local statement_timeout = '3s'");
    await client.query("set local lock_timeout = '1s'");
    await client.query("set local search_path = pg_catalog");
    const destination = compose
      ? "select current_database()='ocw' and inet_server_port()=5432 as valid"
      : "select current_database()='ocw_e2e' as valid";
    requireMatch(single(await client.query(destination)).valid === true);
    const output = await execute(client, kind, args);
    requireMatch((await client.query("commit")).command === "COMMIT");
    return output;
  } catch {
    if (active) {
      try {
        await client.query("rollback");
      } catch {
        // The launcher discards this one-use client even if rollback fails.
      }
    }
    throw new Error("Artifact observation refused");
  }
}
