import { randomUUID } from "node:crypto";
import type pg from "pg";

/** Representative pre-upgrade relations in a disposable tenant. No credentials leave the device fixture. */
export async function seedDeviceReferences(
  su: pg.Client,
  id: string,
  organizationId: string,
  ownerUserId: string,
  other: string,
) {
  const project = randomUUID(),
    conversation = randomUUID(),
    session = randomUUID(),
    command = randomUUID();
  await su.query(
    "insert into app.projects (id,organization_id,device_id,local_id,name) values ($1,$2,$3,'p','Fixture')",
    [project, organizationId, id],
  );
  await su.query(
    "insert into app.device_grants (organization_id,device_id,principal_kind,principal_id,max_mode,created_by) values ($1,$2,'user',$3,'plan',$4)",
    [organizationId, id, other, ownerUserId],
  );
  await su.query(
    "insert into app.conversations (id,organization_id,kind,name) values ($1,$2,'work_session','Fixture')",
    [conversation, organizationId],
  );
  await su.query(
    "insert into app.work_sessions (id,organization_id,conversation_id,project_id,device_id,title,created_by,status) values ($1,$2,$3,$4,$5,'Fixture',$6,'idle')",
    [session, organizationId, conversation, project, id, ownerUserId],
  );
  await su.query(
    "insert into app.work_prompts (organization_id,work_session_id,author_user_id,body,position,status) values ($1,$2,$3,'Test',1,'completed')",
    [organizationId, session, ownerUserId],
  );
  await su.query(
    "insert into app.device_commands (id,organization_id,device_id,work_session_id,kind) values ($1,$2,$3,$4,'session.start')",
    [command, organizationId, id, session],
  );
  const read = async () =>
    (
      await su.query(
        `select to_jsonb(p) as project,to_jsonb(s) as session,to_jsonb(q) as history,to_jsonb(c) as command,to_jsonb(g) as grant
    from app.projects p join app.work_sessions s on s.project_id=p.id
    join app.work_prompts q on q.work_session_id=s.id
    join app.device_commands c on c.work_session_id=s.id and c.device_id=p.device_id
    join app.device_grants g on g.device_id=p.device_id where p.device_id=$1 and s.device_id=$1`,
        [id],
      )
    ).rows;
  return read;
}
