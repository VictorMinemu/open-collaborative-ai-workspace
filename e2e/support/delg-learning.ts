import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../../packages/contracts/src/tool-approvals";
import { asSuperuser } from "./superuser";

/** This helper has no API entry point. Authorizing records are never accepted
 * as fixture inputs. Even CI's normal disposable database is out of scope. */
const endpoints = ["a", "b"].map((name) => `http://fake-mcp:6891/inventory/${name}/mcp`);
export function assertAdaptiveTarget(env: Record<string, string | undefined>) {
  const refuse = () => {
    throw new Error("Expected the isolated 07.38 disposable database and fake connector");
  };
  const url = URL.parse(env.MIGRATE_SUPERUSER_URL ?? "");
  if (
    env.COMPOSE_PROJECT_NAME !== "ocw-delegation-0738" ||
    env.OCW_E2E_STORAGE_PROJECT !== "ocw-delegation-0738-storage" ||
    env.OCW_E2E_BASE_URL !== "http://127.0.0.1:6889" ||
    env.OCW_E2E_API_URL !== "http://127.0.0.1:6890" ||
    env.OCW_E2E_FAKE_URL !== "http://127.0.0.1:6891" ||
    env.OCW_MODEL_PROVIDER !== "mock" ||
    env.OCW_INVENTORY_ENDPOINTS !== endpoints.join(",") ||
    !url ||
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") ||
    url.port !== "6802" ||
    url.pathname !== "/ocw_e2e" ||
    url.search ||
    url.hash ||
    !/^postgres(?:ql)?:\/\/(?:postgres(?::[^/@?#\\]+)?@)?(?:localhost|127\.0\.0\.1):6802\/ocw_e2e$/.test(
      env.MIGRATE_SUPERUSER_URL ?? "",
    )
  )
    refuse();
}
export interface Control {
  organizationId: string;
  requesterId: string;
  agentId: string;
  ruleId: string;
  installationId: string;
  recordId: number;
  reviewers: string[];
  endpoint: string;
}
interface Verified extends Control {
  closed: boolean;
  activated: boolean;
  verified: boolean;
  distinctReviewers: number;
  manualCalls: number;
}
const hash = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");
const controlBinding = (v: Control) =>
  hash([
    v.organizationId,
    v.requesterId,
    v.agentId,
    v.ruleId,
    v.installationId,
    v.recordId,
    [...v.reviewers].sort(),
    v.endpoint,
  ]);
export function validateControls(expected: Control, v: Verified | undefined) {
  if (
    !v?.closed ||
    v.activated ||
    !v.verified ||
    v.manualCalls !== 2 ||
    v.distinctReviewers !== 2 ||
    !endpoints.includes(v.endpoint) ||
    v.reviewers.length !== 2 ||
    new Set(v.reviewers).size !== 2 ||
    !Number.isSafeInteger(v.recordId) ||
    v.recordId <= 0 ||
    v.recordId > 2147483647 ||
    v.reviewers.includes(v.requesterId) ||
    controlBinding(expected) !== controlBinding(v)
  )
    throw new Error("Missing or mismatched real control observations");
}
type Series = "eligible" | "recovery";
const DAY = 86400000;
const ROWS = 120;
interface Closed {
  prediction: string;
  source: string;
  sourceMessage: string;
  decision: string;
  effect: string;
  returned: string;
  returnMessage: string;
  execution: string;
  reviewer: string;
  predicted: number;
  decided: number;
  completed: number;
  action: string;
  occurrence: string;
  result: "succeeded" | "failed";
}
interface Row extends Closed {
  receipt: string;
}
function receipt(c: Control, ruleId: string, partition: string, r: Closed) {
  return hash([
    "closed.lookup",
    1,
    c.organizationId,
    ruleId,
    partition,
    r.prediction,
    r.source,
    r.action,
    r.occurrence,
    r.predicted,
    r.decision,
    r.reviewer,
    r.decided - r.predicted,
    "approved",
    r.decided,
    r.effect,
    r.returned,
    r.execution,
    r.result,
    r.completed,
  ]);
}
function retired(c: Control, ruleId: string, partition: string, completed: number, index: number): Row {
  const prediction = randomUUID(),
    source = randomUUID();
  const r: Closed = {
    prediction,
    source,
    sourceMessage: randomUUID(),
    decision: randomUUID(),
    effect: randomUUID(),
    returned: randomUUID(),
    returnMessage: randomUUID(),
    execution: randomUUID(),
    reviewer: c.reviewers[index % 2] ?? "",
    predicted: completed - 4100,
    decided: completed - 100,
    completed,
    action: hash(["retired.lookup", 1, partition, prediction, c.installationId, c.recordId]),
    occurrence: hash(["retired.lookup.event", 1, partition, prediction, source]),
    result: index < 0 ? "failed" : "succeeded",
  };
  if (index < 0) r.reviewer = c.reviewers[0] ?? "";
  return { ...r, receipt: receipt(c, ruleId, partition, r) };
}
export function buildWindow(c: Control, now: number, series: Series) {
  const ruleId = randomUUID();
  const partition = hash(["retired.evidence", 1, controlBinding(c), ruleId]);
  const start = now - 16 * DAY - 3600000;
  const created = start - 3 * DAY,
    enrolled = created + 3600000;
  const incident = series === "recovery" ? start - DAY : null;
  const adverse = incident ? retired(c, ruleId, partition, incident - 1000, -1) : null;
  const rows = Array.from({ length: ROWS }, (_, i) =>
    retired(c, ruleId, partition, start + Math.trunc((16 * DAY * i) / (ROWS - 1)), i),
  );
  return { series, created, enrolled, incident, adverse, ruleId, partition, rows };
}
export function checkWindow(v: ReturnType<typeof buildWindow>, c: Control, now: number) {
  const invalid = (): never => {
    throw new Error("Incomplete or invalid passive history");
  };
  const first = v.rows.at(0),
    last = v.rows.at(-1);
  if (
    !first ||
    !last ||
    v.rows.length !== ROWS ||
    !Number.isSafeInteger(now) ||
    v.created >= v.enrolled ||
    v.enrolled < now - 90 * DAY ||
    v.partition !== hash(["retired.evidence", 1, controlBinding(c), v.ruleId]) ||
    v.ruleId === c.ruleId ||
    first.predicted <= (v.incident ?? v.enrolled) ||
    last.completed - first.completed < 16 * DAY ||
    last.completed > now ||
    last.completed < now - 72 * 3600000 ||
    new Set(v.rows.map((r) => r.reviewer)).size !== 2 ||
    new Set(v.rows.map((r) => Math.floor(r.completed / DAY))).size < 16
  )
    invalid();
  if (v.series === "recovery") {
    if (
      !v.incident ||
      !v.adverse ||
      v.adverse.result !== "failed" ||
      v.adverse.completed >= v.incident ||
      v.adverse.predicted <= v.enrolled
    )
      invalid();
  } else if (v.series !== "eligible" || v.incident !== null || v.adverse !== null) invalid();
  const seen = new Set<string>();
  let after = v.enrolled;
  for (const row of [...(v.adverse ? [v.adverse] : []), ...v.rows]) {
    if (
      !Number.isSafeInteger(row.predicted) ||
      !Number.isSafeInteger(row.decided) ||
      !Number.isSafeInteger(row.completed) ||
      row.predicted <= after ||
      row.decided - row.predicted < 2000 ||
      row.decided >= row.completed ||
      (row !== v.adverse && row.result !== "succeeded") ||
      !c.reviewers.includes(row.reviewer) ||
      row.receipt !== receipt(c, v.ruleId, v.partition, row)
    )
      invalid();
    for (const id of [
      row.prediction,
      row.source,
      row.sourceMessage,
      row.decision,
      row.effect,
      row.returned,
      row.returnMessage,
      row.execution,
      row.receipt,
    ]) {
      if (!id || seen.has(id)) invalid();
      seen.add(id);
    }
    after = row.completed;
  }
}

/** Re-evaluated in the same statement as every historical insert. Matching
 * requires two different humans' real applied, consumed reviews, two actual
 * successful return calls and the owner's completed enrollment and closure. */
const verifiedControl = `
  select r.*,f.epoch,mt.openclaw_name as tool,s.url,observed.conversation,
    observed.approvers,observed.calls,observed.distinct_people
  from app.adaptive_rules r
  join app.adaptive_families f on f.organization_id=r.organization_id and f.id=r.family_id
  join app.agents b on b.organization_id=r.organization_id and b.id=r.agent_id and b.owner_user_id=r.requester_id
    and b.scope='personal' and b.deleted_at is null and b.status='ready'
  join auth.session z on z.id::text=r.owner_session_id and z.active_organization_id=r.organization_id
    and z.user_id=r.requester_id and z.expires_at>clock_timestamp()
  join app.mcp_servers s on s.organization_id=r.organization_id and s.id=r.installation_id
    and s.auth_mode='inventory_public' and s.org_enabled and s.personal_allowed and s.status='ready'
  join app.mcp_server_tools mt on mt.organization_id=s.organization_id and mt.server_id=s.id
    and mt.name='read_record' and mt.read_only and not mt.destructive
  cross join lateral (
    select count(*)::integer calls,count(distinct d.reviewer_id)::integer distinct_people,
      (array_agg(t.conversation_id))[1] conversation,array_agg(distinct d.reviewer_id order by d.reviewer_id) approvers
    from app.adaptive_predictions p
    join app.adaptive_decisions d on d.organization_id=r.organization_id and d.prediction_id=p.id
      and d.outcome='approved' and d.action_digest=p.action_digest and d.rule_id=r.id
    join app.adaptive_reviewers v on v.organization_id=r.organization_id and v.rule_id=r.id and v.reviewer_id=d.reviewer_id
      and v.reviewer_id<>r.requester_id
    join app.approval_requests a on a.organization_id=r.organization_id and a.id=p.approval_id
      and a.kind='tool.call' and a.status='applied' and a.action_hash=p.action_digest and a.event_id=p.event_id
      and a.decided_by=d.reviewer_id and a.consumed_at is not null and a.requested_for_user_id=r.requester_id
      and a.requested_by_agent_id=r.agent_id and a.undone_at is null and a.reported_edited_at is null
    join app.tool_call_approvals t on t.organization_id=r.organization_id and t.id=a.resource_id
      and t.source_id=s.id and t.source_kind='mcp' and t.tool=mt.openclaw_name and t.connection_id is null
      and t.arguments_canonical::jsonb=jsonb_build_object('id',r.record_id)
    join app.adaptive_effects e on e.organization_id=r.organization_id and e.prediction_id=p.id
      and e.result='succeeded' and e.action_digest=p.action_digest
    join app.agent_tool_calls x on x.organization_id=r.organization_id and x.id=e.execution_id
      and x.event_id=e.event_id and x.approval_id=a.id and x.status='ok' and x.completed_at is not null
      and x.source_id=s.id and x.tool=t.tool and x.user_id=r.requester_id and x.agent_id=r.agent_id
    join app.agent_turns u on u.organization_id=r.organization_id and u.event_id=e.event_id
      and u.message_id=a.card_message_id and u.conversation_id=t.conversation_id
    where p.organization_id=r.organization_id and p.rule_id=r.id and p.mode='manual' and p.eligible
      and p.retired_review_digest is null and p.created_at>=r.enrolled_at and e.created_at<=r.ended_at
  ) observed
  where current_database()='ocw_e2e' and r.organization_id=$1 and r.requester_id=$2 and r.agent_id=$3
    and r.installation_id=$4 and r.id=$5 and r.record_id=$6 and s.url=$7 and observed.approvers=$8::uuid[]
    and observed.calls=2 and observed.distinct_people=2 and r.enrolled_at is not null and r.ended_at is not null
    and r.suspended_at is null and r.revision=3 and r.version=1 and f.epoch=1
    and (select count(*) from app.adaptive_reviewers where organization_id=$1 and rule_id=$5)=2
    and not exists (select from app.adaptive_rules n where n.organization_id=$1 and n.family_id=f.id and n.id<>r.id)
    and not exists (select from app.adaptive_holds h where h.organization_id=$1 and h.family_id=f.id)
    and not exists (select from app.adaptive_activations a where a.organization_id=$1 and a.family_id=f.id)
    and not exists (select from app.adaptive_claims c where c.organization_id=$1 and c.family_id=f.id)
  for update of r,f`;

/** The statement inserts a new passive enrollment, past reviewer disclosure,
 * terminal turns, manual observations and optional past negative event.
 * No approval, vote, activation, release, claim or active execution is written. */
export async function seedAdaptiveWindow(control: Control, series: Series) {
  assertAdaptiveTarget(process.env);
  const values = [
    control.organizationId,
    control.requesterId,
    control.agentId,
    control.installationId,
    control.ruleId,
    control.recordId,
    control.endpoint,
    [...control.reviewers].sort(),
  ];
  const proof = (
    await asSuperuser<Verified & { now: string }>(
      `with c as (${verifiedControl})
    select c.organization_id as "organizationId",c.id as "ruleId",c.agent_id as "agentId",c.requester_id as "requesterId",
      c.record_id as "recordId",c.installation_id as "installationId",c.approvers reviewers,c.url endpoint,
      c.ended_at is not null as closed,false as activated,c.calls=2 as verified,c.distinct_people as "distinctReviewers",
      c.calls as "manualCalls",floor(extract(epoch from clock_timestamp())*1000)::bigint as now from c`,
      values,
    )
  ).rows[0];
  validateControls(control, proof);
  const now = Number(proof?.now);
  const window = buildWindow(control, now, series);
  checkWindow(window, control, now);
  const { ruleId, partition, adverse, rows, created, enrolled, incident } = window;
  const entries = adverse ? [adverse, ...rows] : rows;
  const result = await asSuperuser<{ n: number; seen: number; issues: number }>(
    `with c as materialized (${verifiedControl}),
   r as (
    insert into app.adaptive_rules(id,organization_id,created_at,family_id,requester_id,agent_id,version,revision,installation_id,
      record_id,endpoint_digest,schema_digest,account_digest,authority_digest,reviewer_digest,audience_digest,destination_digest,
      operation_digest,partition_digest,disclosure_digest,risk_version,policy_revision,enrolled_by,owner_session_id,enrolled_at)
    select $9,organization_id,$10,family_id,requester_id,agent_id,version+1,2,installation_id,record_id,endpoint_digest,schema_digest,
      account_digest,authority_digest,reviewer_digest,audience_digest,destination_digest,operation_digest,$11,$12,risk_version,
      policy_revision,enrolled_by,owner_session_id,$13 from c returning *
   ), pool as (
    insert into app.adaptive_reviewers(organization_id,created_at,rule_id,reviewer_id,position)
    select r.organization_id,r.created_at,r.id,v.reviewer_id,v.position
      from r join app.adaptive_reviewers v on v.organization_id=r.organization_id and v.rule_id=$5
    returning reviewer_id
   ), cases as materialized (
    select j.*,r.id rule_id,r.organization_id,r.requester_id,r.agent_id,r.family_id,r.installation_id,c.conversation,c.tool,c.epoch
    from r cross join c cross join jsonb_to_recordset($14::jsonb)
      as j(prediction uuid,source uuid,"sourceMessage" uuid,decision uuid,effect uuid,returned uuid,"returnMessage" uuid,
        execution uuid,reviewer uuid,predicted bigint,decided bigint,completed bigint,action text,occurrence text,result text,receipt text)
    join pool on pool.reviewer_id=j.reviewer
   ), turns as (
    insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,
      created_at,done_at,tainted,tools,tool_calls)
    select t.id,q.organization_id,q.agent_id,q.requester_id,q.conversation,'dm',t.message,
      to_timestamp(t.start_ms/1000.0),to_timestamp(t.stop_ms/1000.0),t.ran,array[q.tool],t.ran::int
      from cases q cross join lateral (values
       (q.source,q."sourceMessage",q.predicted-100,q.predicted+50,false),
       (q.returned,q."returnMessage",q.decided+1,q.completed+10,true)
      ) t(id,message,start_ms,stop_ms,ran) returning event_id
   ), calls as (
    insert into app.agent_tool_calls(id,organization_id,event_id,agent_id,user_id,tool,source_kind,source_id,
      decision,status,duration_ms,created_at,completed_at)
    select execution,organization_id,returned,agent_id,requester_id,tool,'mcp',installation_id,'allowed',
      case result when 'succeeded' then 'ok' else 'error' end,80,to_timestamp((decided+10)/1000.0),
      to_timestamp((completed-10)/1000.0) from cases join turns on event_id=returned returning id
   ), predictions as (
    insert into app.adaptive_predictions(id,organization_id,created_at,rule_id,partition_digest,event_id,retired_review_digest,
      action_digest,occurrence_digest,mode,eligible,reason)
    select prediction,organization_id,to_timestamp(predicted/1000.0),rule_id,$11,source,receipt,action,occurrence,
      'manual',true,'eligible' from cases join turns on event_id=source returning id
   ), decisions as (
    insert into app.adaptive_decisions(id,organization_id,created_at,prediction_id,rule_id,reviewer_id,decision_ms,action_digest,outcome)
    select decision,organization_id,to_timestamp(decided/1000.0),prediction,rule_id,reviewer,decided-predicted,action,'approved'
      from cases join predictions on id=prediction returning prediction_id
   ), effects as (
    insert into app.adaptive_effects(id,organization_id,created_at,prediction_id,event_id,action_digest,result,execution_id)
    select effect,organization_id,to_timestamp(completed/1000.0),prediction,returned,action,result,execution
     from cases join decisions on prediction_id=prediction join calls on id=execution returning prediction_id
   ), incident as (
    insert into app.adaptive_holds(organization_id,created_at,family_id,prediction_id,source_digest,epoch,reason,releasable)
    select organization_id,$15,family_id,prediction,$16,epoch,'failed',true from cases join effects on prediction_id=prediction
      where result='failed' returning id
   )
   select (select count(*)::int from effects) n,(select count(*)::int from turns) seen,(select count(*)::int from incident) issues`,
    [
      ...values,
      ruleId,
      new Date(created),
      partition,
      hash(["retired.consent", 1, partition, enrolled]),
      new Date(enrolled),
      JSON.stringify(entries),
      incident ? new Date(incident) : null,
      hash(["retired.incident", 1, ruleId, incident]),
    ],
  );
  const verified = result.rows[0];
  if (
    verified?.n !== entries.length ||
    verified.seen !== 2 * entries.length ||
    verified.issues !== (incident ? 1 : 0)
  )
    throw new Error("Passive history was not fully linked");
  return { ruleId, revision: 2 };
}
