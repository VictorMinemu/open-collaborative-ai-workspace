import { randomUUID } from "node:crypto";
import type { FollowUpTerms, MissionPlan } from "@ocw/contracts";
import type pg from "pg";

export const BACKGROUND_TABLES = [
  "pulse_limits",
  "pulse_enrollments",
  "pulse_days",
  "pulse_reservations",
  "background_occurrences",
  "background_requests",
  "routine_bindings",
  "follow_ups",
  "follow_up_revisions",
  "background_evidence",
  "missions",
  "mission_revisions",
  "helper_batches",
  "task_helpers",
  "background_executions",
  "background_failures",
  "automation_watch_items",
  "pulse_people",
  "pulse_wakes",
  "pulse_told",
  "pulse_matters",
].map((name) => `app.${name}`);

export async function seedBackground(c: pg.Client, org: string, user: string, bot: string, dm: string) {
  const q = (stmt: string, args: unknown[] = []) => c.query(stmt, [org, user, bot, ...args]);
  const pulse = randomUUID(),
    occurrence = randomUUID(),
    follow = randomUUID(),
    mission = randomUUID(),
    task = randomUUID(),
    parent = randomUUID(),
    child = randomUUID(),
    batch = randomUUID(),
    helper = randomUUID(),
    automation = randomUUID(),
    run = randomUUID();
  const plan: MissionPlan = {
    objective: "Check the record",
    criteria: ["Current", "Reviewed", "Approved"].map((label) => ({ id: randomUUID(), label })),
    assumptions: [],
    steps: ["Check the date"],
  };
  const terms: FollowUpTerms = {
    objective: "Review",
    actions: ["read", "compare", "record"],
    requiresApproval: ["close"],
    criteria: [{ id: randomUUID(), label: "Due", test: "date_reached" }],
    reviewDays: 1,
    reminderDays: null,
    timeZone: "UTC",
    source: { kind: "date", date: "2030-01-02" },
    assessment: "deterministic",
  };
  await c.query("begin");
  try {
    await c.query("insert into app.pulse_limits(organization_id,user_id,daily_micros) values ($1,$2,1)", [
      org,
      user,
    ]);
    await c.query(
      "insert into app.pulse_days(organization_id,user_id,day,held_micros) values ($1,$2,current_date,1)",
      [org, user],
    );
    await c.query(
      "insert into app.background_requests(organization_id,user_id,request_id,resource_id,action_hash) values($1,$2,uuidv7(),$3,repeat('a',64))",
      [org, user, pulse],
    );
    await q(
      `insert into app.pulse_enrollments(organization_id,user_id,agent_id,id,settings) values ($1,$2,$3,$4,'{"days":[1],"start":"09:00","end":"17:00","timeZone":"UTC","intervalMinutes":60}')`,
      [pulse],
    );
    await q(
      `insert into app.background_occurrences(organization_id,user_id,agent_id,pulse_id,id,slot,scheduled_at,cause,revision,limit_version)
            values($1,$2,$3,$4,$5,'2030-01-02T09:00',now(),'pulse',1,1)`,
      [pulse, occurrence],
    );
    await q(
      `insert into app.pulse_reservations(organization_id,user_id,agent_id,occurrence_id,generation_id,day,maximum_micros,limit_version,price_revision,model_revision)
            values($1,$2,$3,$4,uuidv7(),current_date,1,1,'a','b')`,
      [occurrence],
    );
    await q(
      `insert into app.automations(organization_id,run_as_user_id,agent_id,id,created_by,name,instructions,trigger_kind,schedule_cron,time_zone,target_kind)
            values($1,$2,$3,$4,$2,'Morning','Review','schedule','0 9 * * 1-5','UTC','dm')`,
      [automation],
    );
    await q(
      `insert into app.routine_bindings(organization_id,user_id,agent_id,template_id,request_id,automation_id) values($1,$2,$3,'morning',uuidv7(),$4)`,
      [automation],
    );
    await c.query(
      `insert into app.automation_runs(organization_id,automation_id,id,trigger,status) values($1,$2,$3,'manual','failed')`,
      [org, automation, run],
    );
    await q(
      `insert into app.background_failures(organization_id,user_id,agent_id,automation_id,run_id,cause) values ($1,$2,$3,$4,$5,'outcome_unknown')`,
      [automation, run],
    );
    await q(
      `insert into app.automation_watch_items(organization_id,user_id,agent_id,automation_id,kind,key_hash,held_title,held_reason) values ($1,$2,$3,$4,'item',repeat('c',64),'Invoice','Due tomorrow')`,
      [automation],
    );
    await q(
      `insert into app.follow_ups(organization_id,user_id,agent_id,conversation_id,id,source_kind) values ($1,$2,$3,$4,$5,'date')`,
      [dm, follow],
    );
    await q(
      `insert into app.follow_up_revisions(organization_id,user_id,agent_id,follow_up_id,revision,action_hash,terms) values ($1,$2,$3,$4,1,repeat('a',64),$5)`,
      [follow, terms],
    );
    await q(
      `insert into app.background_evidence(organization_id,user_id,agent_id,follow_up_id,revision,criterion_id,outcome) values ($1,$2,$3,$4,1,$5,'pending')`,
      [follow, terms.criteria[0]?.id],
    );
    await q(
      `insert into app.bot_tasks(organization_id,requester_user_id,agent_id,conversation_id,id,started_event_id,current_event_id,goal,max_turns,deadline_at)
             values ($1,$2,$3,$4,$5,$6,$6,'Review',20,now()+interval '1 day')`,
      [dm, task, parent],
    );
    await q(
      `insert into app.missions(organization_id,user_id,agent_id,conversation_id,id,task_id,status,decided_at) values ($1,$2,$3,$4,$5,$6,'accepted',now())`,
      [dm, mission, task],
    );
    await q(
      `insert into app.mission_revisions(organization_id,user_id,agent_id,mission_id,revision,action_hash,plan,max_turns,max_hours) values ($1,$2,$3,$4,1,repeat('b',64),$5,20,24)`,
      [mission, plan],
    );
    await q(
      `insert into app.agent_turns(organization_id,user_id,agent_id,conversation_id,conversation_kind,task_id,event_id,message_id,private_kind)
            values ($1,$2,$3,$4,'dm',$5,$6,uuidv7(),null), ($1,$2,$3,$4,'dm',$5,$7,uuidv7(),'helper')`,
      [dm, task, parent, child],
    );
    await q(
      `insert into app.helper_batches(organization_id,user_id,agent_id,conversation_id,task_id,parent_event_id,id) values ($1,$2,$3,$4,$5,$6,$7)`,
      [dm, task, parent, batch],
    );
    await q(
      `insert into app.task_helpers(organization_id,user_id,agent_id,conversation_id,task_id,parent_event_id,batch_id,id,slot,name,normalized_name,assignment)
            values ($1,$2,$3,$4,$5,$6,$7,$8,1,'Review','review','Check dates')`,
      [dm, task, parent, batch, helper],
    );
    await q(
      `insert into app.background_executions(organization_id,user_id,agent_id,conversation_id,task_id,parent_event_id,helper_id,event_id,ordinal,connection_id,lane_id,model_revision)
            values ($1,$2,$3,$4,$5,$6,$7,$8,1,uuidv7(),uuidv7(),'a')`,
      [dm, task, parent, helper, child],
    );
    const { rows } = await q(
      `insert into app.pulse_people(organization_id,user_id,agent_id,state,decided_by,plan,look_at)
            values ($1,$2,$3,'waiting','default','{"days":[1],"start":"09:00","end":"17:00","timeZone":"UTC","messagesPerDay":5,"wakesPerDay":8}',now()) returning id`,
    );
    await q(
      `insert into app.pulse_wakes(organization_id,user_id,agent_id,pulse_id,cause,event_id,tainted,day,lease_until) values ($1,$2,$3,$4,'planned',uuidv7(),false,current_date,now())`,
      [rows[0].id],
    );
    await c.query(
      "insert into app.pulse_told(organization_id,user_id,pulse_id,key_hash) values ($1,$2,$3,repeat('a',64))",
      [org, user, rows[0].id],
    );
    await c.query(
      "insert into app.pulse_matters(organization_id,user_id,pulse_id,what,tainted,expires_at) values ($1,$2,$3,'Ask again',false,now()+interval '1 day')",
      [org, user, rows[0].id],
    );
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
  return { pulse, occurrence, follow, mission, task, parent, child, batch, helper, automation, run };
}
