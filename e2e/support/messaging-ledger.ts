import { assertMessagingRun } from "./messaging-control";
import { asSuperuser } from "./superuser";

interface Counts {
  turns: number;
  attempted: number;
  charged: number;
  spent: number;
  held: number;
  admitted: number;
  suppressed: number;
  queued: number;
  attempts: number;
  submitted: number;
  uncertain: number;
  reviewed: number;
  stopped: number;
  audits: number;
  modelAudits: number;
  deliveryAudits: number;
  unsafeAudits: number;
}
// Independent read-only oracle. The browser never receives this connection or any raw record.
export async function ledger(linkId: string) {
  assertMessagingRun(process.env);
  const url = new URL(process.env.MIGRATE_SUPERUSER_URL ?? "");
  if (
    url.pathname !== "/ocw_e2e" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.port !== process.env.OCW_POSTGRES_PORT
  )
    throw Error("Missing disposable database");
  const { rows } = await asSuperuser<Counts>(
    `
 with turns as (select id,state,attempted_at,stopped_at from app.messaging_generations where link_id=$1),
 deliveries as (select id,state,attempts,acknowledged_at from app.messaging_outbox where link_id=$1),
 contacts as (select id,suppressed from app.messaging_threads where link_id=$1),
 audit as (select action,metadata from app.audit_events where action like 'messaging.%' and resource_id in (
    select id::text from turns union all select id::text from deliveries union all select id::text from contacts union all select $1::uuid::text
 ))
 select (select count(*)::int from turns) as turns,
 (select count(*)::int from turns where attempted_at is not null) as attempted,
 (select count(*)::int from turns where stopped_at is not null) as stopped,
 (select count(*)::int from app.messaging_usage where link_id=$1) as charged,
 (select coalesce(sum(spent),0)::int from app.messaging_days where link_id=$1 and thread_id is null) as spent,
 (select coalesce(sum(held),0)::int from app.messaging_days where link_id=$1 and thread_id is null) as held,
 (select coalesce(sum(admitted),0)::int from app.messaging_days where link_id=$1 and thread_id is null) as admitted,
 (select count(*)::int from contacts where suppressed) as suppressed,
 (select count(*)::int from deliveries where state in ('queued','attempting')) as queued,
 (select coalesce(sum(attempts),0)::int from deliveries) as attempts,
 (select count(*)::int from deliveries where state in ('submitted','delivered')) as submitted,
 (select count(*)::int from deliveries where state='unknown') as uncertain,
 (select count(*)::int from deliveries where acknowledged_at is not null) as reviewed,
 (select count(*)::int from audit) as audits,
 (select count(*)::int from audit where action='messaging.model_attempt') as "modelAudits",
 (select count(*)::int from audit where action='messaging.delivery_attempt') as "deliveryAudits",
 (select count(*)::int from audit where metadata::text ~* 'PRIVATE_CANARY|ticket information|@lid|@s.whatsapp.net|bot token|credential|message body') as "unsafeAudits"
 `,
    [linkId],
  );
  const row = rows[0];
  if (!row) throw Error("Missing counts");
  return row;
}
