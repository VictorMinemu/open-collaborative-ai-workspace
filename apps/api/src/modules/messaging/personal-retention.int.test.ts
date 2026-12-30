import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { addMember } from "../../testing-hr";
import { createPermissionService } from "../organization";
import type { Connections } from "./link-lifecycle";
import { createPersonalPurge, runPersonalTick } from "./personal-retention";
import { PairingFrames } from "./qr";
import { messagingTest } from "./testing";
import { eventually } from "./testing-telegram";
import { personalWorker, seedPersonalLink } from "./testing-whatsapp";
import { createWhatsAppController } from "./whatsapp";

// Phase 34 (D-02, D-04, D-06): the minute tick of personal WhatsApp. Text past the member's retention goes, drafts nobody
// sent lose their text, and follow-ups due within two minutes get one ids-only sync job in their own tenant. A member
// who is deactivated takes their personal WhatsApp with them, and their worker is logged out after the commit.
const worker = personalWorker();
const get = messagingTest();
let controller: ReturnType<typeof createWhatsAppController> | undefined;
afterAll(async () => controller?.close());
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

/** A connected (verified) personal link of `user` in `org`, with one chat. */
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
         retention_revision,retention_at,risk_by,risk_at,status,claimed,key_revision,fingerprint,verified_at)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected',true,1,$3,now()) returning id`,
      [org, user, hex()],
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

describe("a fair sweep (CR-03)", () => {
  /** `n` members of a new organization, each with a connected link that never synced and a follow-up due now. */
  async function stuckOrg(n: number, switchOn = true) {
    const s = get();
    const { org, user } = await seedOrg();
    const links: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = i === 0 ? user : randomUUID();
      if (i > 0) {
        await s.su.query("insert into auth.user(id,name,email) values ($1,'Stuck',$2)", [
          id,
          `${id}@example.test`,
        ]);
        await s.su.query(
          "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Stuck','standard')",
          [org, id],
        );
      }
      links.push((await seedLink(org, id)).link);
      await followUp(org, id, await agentOf(org, id), 30);
    }
    if (!switchOn)
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
        [org],
      );
    return { org, links };
  }

  it("rotates more than 100 links that never sync to the back, so a healthy link still gets its sync", async () => {
    const s = get();
    await s.su.query("delete from pgboss.job where name = 'messaging.personal.sync'");
    // Every earlier link in the database stops being due, so only this case's links compete.
    await s.su.query("update app.automations set status = 'paused' where source_kind = 'personal_whatsapp'");
    await s.su.query("update app.messaging_personal set history_state = 'idle'");
    const stuck = await stuckOrg(105);
    // Links that cannot sync at all are never picked: the switch is off, or the owner left.
    const off = await stuckOrg(1, false);
    const left = await stuckOrg(1);
    const leftOwner = (
      await s.su.query("select owner_user_id from app.messaging_links where id = $1", [left.links[0]])
    ).rows[0].owner_user_id as string;
    await s.su.query("update app.org_members set deactivated_at = now() where user_id = $1", [leftOwner]);
    const healthy = await seedOrg();
    const ok = await seedLink(healthy.org, healthy.user, "idle", "5 minutes");
    await followUp(healthy.org, healthy.user, await agentOf(healthy.org, healthy.user), 30);

    const first = await runPersonalTick(deps());
    expect(first.synced).toBe(100);
    const second = await runPersonalTick(deps());
    const jobs = (await syncJobs()).map((j) => j.linkId);
    expect(jobs).toContain(ok.link);
    expect(second.synced).toBe(6);
    expect(new Set(jobs)).toEqual(new Set([...stuck.links, ok.link]));
    expect(jobs).not.toContain(off.links[0]);
    expect(jobs).not.toContain(left.links[0]);
    // A third tick right away finds nothing: every pick waits for its backoff.
    expect((await runPersonalTick(deps())).synced).toBe(0);
  }, 120_000);
});

describe("paused links (CR-02)", () => {
  it("syncs a paused link again when its follow-up is due, and never while the switch is off", async () => {
    const s = get();
    await s.su.query("delete from pgboss.job where name = 'messaging.personal.sync'");
    await s.su.query("update app.automations set status = 'paused' where source_kind = 'personal_whatsapp'");
    await s.su.query("update app.messaging_personal set history_state = 'idle'");
    const on = await seedOrg();
    const paused = await seedLink(on.org, on.user);
    await s.su.query("update app.messaging_links set status = 'paused' where id = $1", [paused.link]);
    await followUp(on.org, on.user, await agentOf(on.org, on.user), 30);
    const off = await seedOrg();
    const offLink = await seedLink(off.org, off.user);
    await s.su.query("update app.messaging_links set status = 'paused' where id = $1", [offLink.link]);
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
      [off.org],
    );
    await followUp(off.org, off.user, await agentOf(off.org, off.user), 30);

    await runPersonalTick(deps());
    expect(await syncJobs()).toEqual([{ organizationId: on.org, linkId: paused.link, reason: "follow_up" }]);
  });
});

describe("deactivation", () => {
  const stops: Array<{ id: string; revoke: boolean }> = [];
  function connections(): Connections {
    controller ??= createWhatsAppController(deps(), new PairingFrames(), worker.connect, 250);
    const c = controller;
    return {
      frames: new PairingFrames(),
      whatsapp: c,
      telegram: () => {},
      stop: async (id, revoke) => {
        stops.push({ id, revoke });
        return c.stop(id, revoke);
      },
    };
  }
  function usePurge() {
    const s = get();
    // The messaging module set the hook at registration; the test swaps in one bound to its own controller.
    expect(typeof s.core.personalWhatsAppPurge).toBe("function");
    s.core.personalWhatsAppPurge = createPersonalPurge(deps(), connections());
  }
  const personalCounts = async (user: string) =>
    (
      await get().su.query(
        `select (select count(*)::int from app.messaging_personal_chats where owner_user_id = $1) as chats,
                (select count(*)::int from app.messaging_personal_messages where owner_user_id = $1) as messages,
                (select count(*)::int from app.messaging_personal_cursors where owner_user_id = $1) as cursors,
                (select count(*)::int from app.messaging_personal_drafts where owner_user_id = $1) as drafts,
                (select count(*)::int from app.messaging_personal_aliases where owner_user_id = $1) as aliases`,
        [user],
      )
    ).rows[0];

  it("deletes every personal row of the member in the transaction and logs their worker out after commit", async () => {
    const s = get();
    usePurge();
    const leaver = await addMember(s.stack, s.admin.client, "Leaver Person");
    await s.grant(leaver.userId, ["personal"]);
    const lease = await seedPersonalLink(s, leaver.userId);
    const { revision, ...rest } = lease;
    await controller?.start(rest, revision);
    const peer = worker.peer(lease.linkId);
    await peer.started;
    for (const frame of [{ kind: "identity", identity: "34600009001" }, { kind: "drained" }] as const)
      expect((await peer.emit(frame)).kind).toBe("ack");
    await eventually(async () => {
      const r = await s.su.query("select status, fingerprint from app.messaging_links where id = $1", [
        lease.linkId,
      ]);
      return r.rows[0]?.status === "connected" && !!r.rows[0]?.fingerprint;
    });
    const agent = await agentOf(s.org, leaver.userId);
    // ADR-0190: the chat's sealed newest-message key goes with it.
    const anchor = (
      await s.su.query(
        "insert into app.secrets(organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'messaging_credential','x','x','x') returning id",
        [s.org, randomUUID()],
      )
    ).rows[0].id as string;
    const chat = (
      await s.su.query(
        "insert into app.messaging_personal_chats(organization_id,link_id,owner_user_id,handle,name,allowed,allowed_at,anchor_id) values ($1,$2,$3,$4,'Work',true,now(),$5) returning id",
        [s.org, lease.linkId, leaver.userId, hex(), anchor],
      )
    ).rows[0].id as string;
    await s.su.query(
      `insert into app.messaging_personal_messages(organization_id,link_id,chat_id,owner_user_id,provider_key,from_me,kind,body,sent_at,source,expires_at)
       values ($1,$2,$3,$4,$5,true,'text','Hello',now(),'live',now()+interval '14 days')`,
      [s.org, lease.linkId, chat, leaver.userId, hex()],
    );
    const automation = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
           time_zone, target_kind, source_kind, next_run_at)
         values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/5 * * * *', 'UTC', 'dm', 'personal_whatsapp', now()) returning id`,
        [s.org, agent, leaver.userId],
      )
    ).rows[0].id as string;
    await s.su.query(
      "insert into app.messaging_personal_cursors(organization_id,automation_id,chat_id,owner_user_id,last_seq) values ($1,$2,$3,$4,1)",
      [s.org, automation, chat, leaver.userId],
    );
    await s.su.query(
      "insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,body,digest) values ($1,$2,$3,$4,$5,$6,'Reply',$7)",
      [s.org, lease.linkId, chat, leaver.userId, agent, randomUUID(), hex()],
    );
    await s.su.query(
      "insert into app.messaging_personal_aliases(organization_id,link_id,owner_user_id,alias_handle,canonical_handle) values ($1,$2,$3,$4,$5)",
      [s.org, lease.linkId, leaver.userId, hex(), hex()],
    );
    const secret = (
      await s.su.query(
        "insert into app.secrets(organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'messaging_credential','x','x','x') returning id",
        [s.org, randomUUID()],
      )
    ).rows[0].id as string;
    await s.su.query(
      "insert into app.messaging_credentials(organization_id,link_id,generation,kind,handle,secret_id) values ($1,$2,1,'creds',$3,$4)",
      [s.org, lease.linkId, hex(), secret],
    );
    expect(await personalCounts(leaver.userId)).toEqual({
      chats: 1,
      messages: 1,
      cursors: 1,
      drafts: 1,
      aliases: 1,
    });
    const others = await personalCounts(s.admin.userId);
    expect(others.chats).toBeGreaterThan(0);

    const res = await s.admin.client.request("POST", `/api/v1/members/${leaver.userId}/deactivate`);
    expect(res.status).toBe(200);

    expect(await personalCounts(leaver.userId)).toEqual({
      chats: 0,
      messages: 0,
      cursors: 0,
      drafts: 0,
      aliases: 0,
    });
    expect(await personalCounts(s.admin.userId)).toEqual(others);
    expect((await s.su.query("select 1 from app.secrets where id = $1", [anchor])).rowCount).toBe(0);
    const link = (
      await s.su.query(
        `select status, fingerprint, masked, claimed, writer, key_revision,
                (select count(*)::int from app.messaging_credentials c where c.link_id = l.id) as credentials,
                (select count(*)::int from app.secrets x where x.id = $2) as secrets
           from app.messaging_links l where id = $1`,
        [lease.linkId, secret],
      )
    ).rows[0];
    expect(link).toEqual({
      status: "disconnected",
      fingerprint: null,
      masked: null,
      claimed: false,
      writer: null,
      key_revision: 0,
      credentials: 0,
      secrets: 0,
    });
    await eventually(async () => stops.some((x) => x.id === lease.linkId && x.revoke));
    await eventually(async () =>
      peer.received.some((frame) => frame.kind === "stop" && frame.revoke === true),
    );

    // The deactivation audit row is unchanged; the purge's own row carries ids only.
    const audit = await s.su.query<{
      action: string;
      resource_id: string;
      metadata: Record<string, unknown>;
    }>(
      "select action, resource_id, metadata from app.audit_events where action in ('member.deactivated','messaging.personal_purged') and (resource_id = $1 or resource_id = $2) order by action",
      [leaver.userId, lease.linkId],
    );
    expect(audit.rows).toEqual([
      { action: "member.deactivated", resource_id: leaver.userId, metadata: { userId: leaver.userId } },
      {
        action: "messaging.personal_purged",
        resource_id: lease.linkId,
        metadata: { userId: leaver.userId },
      },
    ]);
  });

  it("deactivates a member without a personal link and stops nothing", async () => {
    const s = get();
    usePurge();
    const before = stops.length;
    const plain = await addMember(s.stack, s.admin.client, "Plain Person");
    const res = await s.admin.client.request("POST", `/api/v1/members/${plain.userId}/deactivate`);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(stops.length).toBe(before);
    const purged = await s.su.query(
      "select count(*)::int as n from app.audit_events where action = 'messaging.personal_purged' and metadata->>'userId' = $1",
      [plain.userId],
    );
    expect(purged.rows[0].n).toBe(0);
  });
});
