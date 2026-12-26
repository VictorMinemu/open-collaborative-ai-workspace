import { BUILTIN_TOOLS, ONBOARDING_LIMITS, onboardingAnchorText } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { ONBOARDING_RETRY_SECONDS } from "../agent";
import { systemSkills } from "../skills";
import { onboardingEventId } from "./onboarding-turns";

/**
 * 07.26-10 Task 1 (AGS4-01, AGS4-07; D-01, D-02, D-03, D-13, D-37, D-43, D-44, D-57): the onboarding interview's first
 * turn, end to end. Creating a personal agent records its owner-only `agent_onboarding` row and one ids-only
 * `agent.onboarding_start` job in the create transaction; the job waits for the cell, then posts one platform `generic`
 * anchor card in the DM and delivers one unattended turn on it carrying the internal `onboarding` skill and the owner's
 * context. Real PostgreSQL, Redis and pg-boss; workers off, jobs run with `core.jobs.drain`.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, creates Nova), Mia = `s.alex` (another member), Sam
 * (admin) = `s.victor`, Leo = `s.eve` (organization B).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let rowId: string;

const QUEUE = "agent.onboarding_start";
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const count = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]?.n ?? 0);
const anaId = () => s.samId;

/** Makes every queued start job due now and drains the queue. */
async function drainStart(): Promise<number> {
  await s.su.query(
    "update pgboss.job set start_after = now() where name = $1 and state in ('created', 'retry')",
    [QUEUE],
  );
  return core().jobs.drain(QUEUE);
}

const jobsOf = (id: string) =>
  q(
    "select singleton_key, state, data, start_after, created_on from pgboss.job where name = $1 and data->>'onboardingId' = $2 order by created_on",
    [QUEUE, id],
  );
const messagesIn = (conversationId: string) =>
  count("select count(*)::int as n from app.messages where conversation_id = $1", [conversationId]);
const mentionsOf = (agentId: string) =>
  q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'agent'->>'id' = $2 order by seq",
    [`cell:${s.orgA}`, agentId],
  );
const turnsOf = (agentId: string) =>
  q("select * from app.agent_turns where agent_id = $1 order by created_at", [agentId]);
const rowOf = async (agentId: string) =>
  (await q("select * from app.agent_onboarding where agent_id = $1", [agentId]))[0];

async function createPersonal(name: string): Promise<{ id: string; dm: string }> {
  const res = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name }) as Promise<Res>);
  return { id: res.agent.id as string, dm: res.dmId as string };
}

beforeAll(async () => {
  s = await startSandboxStack();
  // Every other personal agent's start job is out of the way of this file's counts.
  await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: Ana creates Nova and Nova's first interview turn reaches the cell (D-01, D-43, D-44)", () => {
  it("Ana creates Nova → one running agent_onboarding row with the DM as conversation and one agent.onboarding_start job", async () => {
    const nova = await createPersonal("Nova");
    novaId = nova.id;
    novaDm = nova.dm;

    const rows = await q("select * from app.agent_onboarding where organization_id = $1 and agent_id = $2", [
      s.orgA,
      novaId,
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      owner_user_id: anaId(),
      status: "running",
      conversation_id: novaDm,
      runs: 1,
      turns: 0,
      locale: null,
      last_turn_at: null,
      completed_at: null,
    });
    rowId = row.id as string;

    const jobs = await jobsOf(rowId);
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.singleton_key).toBe(`onboarding:${rowId}:1`);
    const delay = (new Date(job.start_after).getTime() - new Date(job.created_on).getTime()) / 1000;
    expect(delay).toBeGreaterThanOrEqual(3);
    expect(delay).toBeLessThanOrEqual(8);
    // Ids only: never a name or a text.
    expect(Object.keys(job.data as Json).sort()).toEqual(["onboardingId", "organizationId", "userId"]);
    expect(job.data).toEqual({ organizationId: s.orgA, onboardingId: rowId, userId: anaId() });

    const audits = await q(
      "select actor_kind, actor_id, resource_type, resource_id, metadata from app.audit_events where action = 'onboarding.started' and resource_id = $1",
      [novaId],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: "user",
      actor_id: anaId(),
      resource_type: "agent",
      resource_id: novaId,
    });
    expect(audits[0]!.metadata).toEqual({ agentId: novaId, trigger: "created" });

    const userEvents = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'onboarding.updated'",
      [`user:${anaId()}`],
    );
    expect(userEvents.map((e) => e.payload)).toEqual([{ agentId: novaId }]);
    expect(
      await count(
        "select count(*)::int as n from app.stream_events where type = 'onboarding.updated' and stream_id like 'org:%'",
      ),
    ).toBe(0);
    // D-01: nothing is posted at create time.
    expect(await messagesIn(novaDm)).toBe(0);
  });

  it("while Nova is provisioning the handler retries, bounded by startRetries × 30 s", async () => {
    expect((await rowOf(novaId))!.status).toBe("running");
    expect(await drainStart()).toBe(1);
    expect(await messagesIn(novaDm)).toBe(0);
    expect(await mentionsOf(novaId)).toEqual([]);
    expect(await turnsOf(novaId)).toEqual([]);

    const queued = (await jobsOf(rowId)).filter((j) => j.state === "created");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.singleton_key).toBe(`onboarding:${rowId}:1:r1`);
    const ahead = (new Date(queued[0]!.start_after).getTime() - Date.now()) / 1000;
    expect(ahead).toBeGreaterThan(ONBOARDING_RETRY_SECONDS - 10);
    expect(ahead).toBeLessThanOrEqual(ONBOARDING_RETRY_SECONDS + 1);

    // Past the window (10 × 30 s), the retry queues nothing further.
    expect(ONBOARDING_LIMITS.startRetries * ONBOARDING_RETRY_SECONDS).toBeLessThan(6 * 60);
    await s.su.query(
      "update app.agent_onboarding set started_at = now() - interval '6 minutes' where id = $1",
      [rowId],
    );
    expect(await drainStart()).toBe(1);
    expect((await jobsOf(rowId)).filter((j) => j.state === "created")).toEqual([]);
    expect(await messagesIn(novaDm)).toBe(0);
    await s.su.query("update app.agent_onboarding set started_at = now() where id = $1", [rowId]);
  });

  it("once ready it posts one platform generic card and delivers one mention anchored on it", async () => {
    const res = await s.cell(`/agents/${novaId}/status`, { status: "ready" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const queued = (await jobsOf(rowId)).filter((j) => j.state === "created");
    expect(queued.map((j) => j.singleton_key)).toEqual([`onboarding:${rowId}:1`]);

    expect(await drainStart()).toBe(1);

    const msgs = await q(
      "select m.id, m.author_kind, m.author_id, m.body, m.origin_kind, m.origin_ref, c.kind, c.title, c.status, c.platform_owned, c.actions from app.messages m join app.message_cards c on c.message_id = m.id where m.conversation_id = $1",
      [novaDm],
    );
    expect(msgs).toHaveLength(1);
    const anchor = msgs[0]!;
    expect(anchor).toMatchObject({
      author_kind: "agent",
      author_id: novaId,
      body: onboardingAnchorText("Nova"),
      origin_kind: "onboarding",
      origin_ref: rowId,
      kind: "generic",
      title: "Getting to know you",
      status: "info",
      platform_owned: true,
      actions: [],
    });

    const events = await mentionsOf(novaId);
    expect(events).toHaveLength(1);
    const ev = events[0]!.payload as Json;
    expect(ev.message.id).toBe(anchor.id);
    expect(ev.message.author).toMatchObject({ kind: "user", id: anaId() });
    expect(ev.eventId).toBe(onboardingEventId(rowId, 1));
    const skill = (await systemSkills()).internal("onboarding");
    expect(ev.turn.onboarding.skill.name).toBe("onboarding");
    expect(ev.turn.onboarding.skill.version).toBe(skill?.version);
    expect(ev.turn.onboarding.skill.text).toBe(skill?.text);
    expect(ev.turn.onboarding.personContext).toMatchObject({
      displayName: "Sam Lee",
      agentName: "Nova",
      importPath: `/agent/${novaId}/import`,
    });

    const turns = await turnsOf(novaId);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn).toMatchObject({
      event_id: onboardingEventId(rowId, 1),
      origin_kind: "onboarding",
      origin_ref: rowId,
      user_id: anaId(),
      message_id: anchor.id,
    });
    expect(turn.tools).toEqual(
      expect.arrayContaining([
        BUILTIN_TOOLS.profilePropose,
        BUILTIN_TOOLS.skillRead,
        BUILTIN_TOOLS.connectorFind,
        // 07.45-18 (D-23, D-28): the interview offers the catalog find (onboarding calls it once after the profile).
        BUILTIN_TOOLS.skillFind,
      ]),
    );
    expect((turn.tools as string[]).filter((t) => t.startsWith("ocw_browser_"))).toEqual([]);
    // D-35: the turn carries the listing hint because the tool is offered.
    expect(ev.turn.skillCatalogHint).toBe(true);
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillFind);

    const row = (await rowOf(novaId))!;
    expect(row.turns).toBe(1);
    expect(row.last_turn_at).not.toBeNull();
  });

  it("a second run of the job delivers nothing new", async () => {
    await core().db.withTenant({ organizationId: s.orgA, userId: anaId() }, (tx) =>
      core().jobs.sendInTx(
        tx,
        QUEUE,
        { organizationId: s.orgA, onboardingId: rowId, userId: anaId() },
        { singletonKey: `onboarding:${rowId}:1` },
      ),
    );
    expect(await drainStart()).toBe(1);
    expect(await messagesIn(novaDm)).toBe(1);
    expect(await mentionsOf(novaId)).toHaveLength(1);
    expect(await turnsOf(novaId)).toHaveLength(1);
    expect((await rowOf(novaId))!.turns).toBe(1);
  });

  it("error, disabled and deleted agents get nothing", async () => {
    await s.su.query(
      "insert into app.bot_policies (organization_id, max_personal_bots_per_user) values ($1, 10) on conflict (organization_id) do update set max_personal_bots_per_user = 10",
      [s.orgA],
    );
    await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
    const broken = await createPersonal("Broken");
    const off = await createPersonal("Off");
    const gone = await createPersonal("Gone");
    await s.su.query("update app.agents set status = 'error' where id = $1", [broken.id]);
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [off.id]);
    await s.su.query("update app.agents set deleted_at = now() where id = $1", [gone.id]);

    expect(await drainStart()).toBe(3);
    for (const a of [broken, off, gone]) {
      expect(await messagesIn(a.dm), a.dm).toBe(0);
      expect(await mentionsOf(a.id)).toEqual([]);
      expect(await turnsOf(a.id)).toEqual([]);
    }
    // No retry job for any of them.
    expect(
      await count("select count(*)::int as n from pgboss.job where name = $1 and state = 'created'", [QUEUE]),
    ).toBe(0);
  });

  it("Ana writes in the DM while the start job runs: no deadlock, the job takes the DM's stream before the row (07.26-42)", async () => {
    await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
    const race = await createPersonal("Race");
    await s.su.query("update app.agents set status = 'ready' where id = $1", [race.id]);
    const raceRow = (await rowOf(race.id))!;
    const topic = `conv:${race.dm}`;
    // Ana's post, as `postHumanMessageWith` orders it: the conversation stream (lockNextSeq), then the interview row
    // (`onboardingBlocksFor`'s lock) in the same transaction.
    const post = new pg.Client({ connectionString: s.stack.db.superuserUrl });
    await post.connect();
    try {
      await post.query("begin");
      await post.query("set local lock_timeout = '10s'");
      await post.query(
        "insert into app.streams (id, organization_id, last_seq) values ($1, $2, 0) on conflict (id) do nothing",
        [topic, s.orgA],
      );
      await post.query("select 1 from app.streams where id = $1 for update", [topic]);
      await s.su.query(
        "update pgboss.job set start_after = now() where name = $1 and state in ('created', 'retry')",
        [QUEUE],
      );
      const drained = core().jobs.drain(QUEUE);
      await new Promise((r) => setTimeout(r, 750));
      await post.query("select id from app.agent_onboarding where id = $1 for update", [raceRow.id]);
      await post.query("commit");
      // One attempt: none failed on a deadlock and came back as a retry.
      expect(await drained, "start job attempts").toBe(1);
    } finally {
      await post.query("rollback").catch(() => {});
      await post.end();
    }
    expect(await messagesIn(race.dm)).toBe(1);
    expect(await turnsOf(race.id)).toHaveLength(1);
    expect((await rowOf(race.id))!.turns).toBe(1);
  });
});
