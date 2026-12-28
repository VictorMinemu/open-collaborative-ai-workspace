import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPermissionService } from "../organization";
import { runPersonalTick } from "./personal-retention";
import { messagingTest } from "./testing";

// Phase 34 (D-02, D-04, D-06): the minute tick of personal WhatsApp. Text past the member's retention goes, drafts nobody
// sent lose their text, and follow-ups due within two minutes get one ids-only sync job in their own tenant.
const get = messagingTest();
const hex = () => randomBytes(32).toString("hex");

async function seedOrg() {
  const s = get();
  const org = randomUUID(),
    user = randomUUID();
  await s.su.query("insert into auth.organization(id,name,slug) values ($1,'Other',$2)", [org, `o-${org}`]);
  await s.su.query("insert into auth.user(id,name,email) values ($1,'Other',$2)", [
    user,
    `${user}@example.test`,
  ]);
  await s.su.query(
    "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Other','admin')",
    [org, user],
  );
  return { org, user };
}

async function agentOf(org: string, user: string) {
  const s = get();
  const id = randomUUID();
  await s.su.query(
    "insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, scope, owner_user_id) values ($1, $2, 'Alter', $3, 'x', 'mock', 'mock-1', 'personal', $4)",
    [id, org, `alter-${id.slice(0, 8)}`, user],
  );
  return id;
}

/** A connected personal link of `user` in `org`, with one chat. */
async function seedLink(org: string, user: string, history: "idle" | "pending" = "idle", syncedAgo?: string) {
  const s = get();
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [org],
  );
  const link = (
    await s.su.query(
      `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
         retention_revision,retention_at,risk_by,risk_at,status,claimed,key_revision)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected',false,1) returning id`,
      [org, user],
    )
  ).rows[0].id as string;
  await s.su.query(
    `insert into app.messaging_personal(organization_id,link_id,owner_user_id,retention_days,history_state,last_sync_at)
     values ($1,$2,$3,14,$4,${syncedAgo ? `now()-interval '${syncedAgo}'` : "null"})`,
    [org, link, user, history],
  );
  const chat = (
    await s.su.query(
      "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,name,allowed,allowed_at) values ($1,$2,$3,$4,'Work',true,now()) returning id",
      [org, link, user, hex()],
    )
  ).rows[0].id as string;
  return { link, chat };
}

async function followUp(org: string, user: string, agent: string, inSeconds: number) {
  await get().su.query(
    `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
       time_zone, target_kind, source_kind, next_run_at)
     values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp',
       now() + make_interval(secs => $4))`,
    [org, agent, user, inSeconds],
  );
}

async function syncJobs() {
  const { rows } = await get().su.query<{ data: Record<string, unknown> }>(
    "select data from pgboss.job where name = 'messaging.personal.sync' order by created_on",
  );
  return rows.map((r) => r.data);
}

const deps = () => {
  const s = get();
  return { core: s.core, perms: createPermissionService(s.core) };
};

describe("the personal tick", () => {
  it("deletes only expired text and erases the text of drafts nobody sent within 60 minutes", async () => {
    const s = get();
    const { link, chat } = await seedLink(s.org, s.member.userId);
    const agent = await agentOf(s.org, s.member.userId);
    const message = async (expires: string) =>
      (
        await s.su.query(
          `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,sent_at,source,expires_at)
           values ($1,$2,$3,$4,$5,true,'text','Hello',now()-interval '20 days','live',${expires}) returning id`,
          [s.org, link, chat, s.member.userId, hex()],
        )
      ).rows[0].id as string;
    const expired = await message("now()-interval '1 hour'");
    const live = await message("now()+interval '1 day'");
    const draft = async (state: string, ago: string) =>
      (
        await s.su.query(
          `insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,state,body,digest,created_at)
           values ($1,$2,$3,$4,$5,$6,$7,'Reply',$8,now()-interval '${ago}') returning id`,
          [s.org, link, chat, s.member.userId, agent, randomUUID(), state, hex()],
        )
      ).rows[0].id as string;
    const stalePending = await draft("pending", "61 minutes");
    const recentPending = await draft("pending", "10 minutes");
    const submitted = await draft("submitted", "61 minutes");
    const staleCancelled = await draft("pending", "61 minutes");
    // A cancelled draft loses its text at once (trigger); backdated, it stays nameless after the tick.
    await s.su.query("update app.messaging_personal_drafts set state = 'cancelled' where id = $1", [
      staleCancelled,
    ]);

    const counts = await runPersonalTick(deps());
    expect(counts.messages).toBeGreaterThanOrEqual(1);
    expect(counts.drafts).toBeGreaterThanOrEqual(1);

    const left = await s.su.query<{ id: string }>(
      "select id from app.messaging_personal_messages where id = any($1::uuid[])",
      [[expired, live]],
    );
    expect(left.rows.map((r) => r.id)).toEqual([live]);
    const drafts = await s.su.query<{ id: string; body: string | null }>(
      "select id, body from app.messaging_personal_drafts where id = any($1::uuid[])",
      [[stalePending, recentPending, submitted, staleCancelled]],
    );
    const body = Object.fromEntries(drafts.rows.map((r) => [r.id, r.body]));
    expect(body).toEqual({
      [stalePending]: null,
      [recentPending]: "Reply",
      [submitted]: "Reply",
      [staleCancelled]: null,
    });
  });

  it("schedules one ids-only sync for a due follow-up or pending history, never for a fresh link, each in its tenant", async () => {
    const s = get();
    await s.su.query("delete from pgboss.job where name = 'messaging.personal.sync'");
    // The member's link from the first case: a follow-up in 90 s, last synced 5 minutes ago.
    await s.su.query(
      "update app.messaging_personal set last_sync_at = now()-interval '5 minutes' where owner_user_id = $1",
      [s.member.userId],
    );
    const memberLink = (
      await s.su.query("select id from app.messaging_links where owner_user_id = $1 and mode = 'personal'", [
        s.member.userId,
      ])
    ).rows[0].id as string;
    const memberAgent = (
      await s.su.query(
        "select agent_id from app.messaging_personal_drafts where owner_user_id = $1 limit 1",
        [s.member.userId],
      )
    ).rows[0].agent_id as string;
    await followUp(s.org, s.member.userId, memberAgent, 90);
    // The admin's link: the same follow-up, but synced a minute ago.
    const fresh = await seedLink(s.org, s.admin.userId, "idle", "1 minute");
    await followUp(s.org, s.admin.userId, await agentOf(s.org, s.admin.userId), 90);
    // Another organization: one link with pending history.
    const other = await seedOrg();
    const pending = await seedLink(other.org, other.user, "pending", "30 seconds");

    await runPersonalTick(deps());

    const jobs = await syncJobs();
    expect(jobs).toEqual(
      expect.arrayContaining([
        { organizationId: s.org, linkId: memberLink, reason: "follow_up" },
        { organizationId: other.org, linkId: pending.link, reason: "history" },
      ]),
    );
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.linkId)).not.toContain(fresh.link);
    for (const job of jobs) expect(Object.keys(job).sort()).toEqual(["linkId", "organizationId", "reason"]);
    // Each job names its own link's organization.
    const owners = await s.su.query<{ id: string; organization_id: string }>(
      "select id, organization_id from app.messaging_links where id = any($1::uuid[])",
      [jobs.map((j) => j.linkId)],
    );
    for (const row of owners.rows)
      expect(jobs.find((j) => j.linkId === row.id)?.organizationId).toBe(row.organization_id);
  });
});
