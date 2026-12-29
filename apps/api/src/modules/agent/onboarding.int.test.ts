import { ONBOARDING_LIMITS } from "@ocw/contracts";
import { agentOnboarding } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { completeOnboarding, ONBOARDING_AFTER_SAVE_NOTE } from "./onboarding";
import { registerOnboardingJobs, runOnboardingSweep } from "./onboarding-routes";

/**
 * 07.26-10 Task 1 (AGS4-01; D-02, D-03, Pitfall 14): the interview blocks ride only the owner's turns of their personal
 * agent, in the interview row's own conversation, while it runs; and the row itself is owner-only under RLS (the app
 * role: another member, the admin, another organization and a user-less session read nothing). Real PostgreSQL and Redis.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owns Nova), Mia = `s.alex` (another member), Sam
 * (admin) = `s.victor`, Leo = `s.eve` (organization B). Scout is the organization's team bot (Ana's DM with it).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const turnsCount = async () =>
  Number((await q("select turns from app.agent_onboarding where agent_id = $1", [novaId]))[0]?.turns);

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("onboarding blocks (D-03, Pitfall 14)", () => {
  it("blocks only for the running row × agent × owner × this conversation", async () => {
    // Ana's own message in her DM with Nova while the interview runs: the turn carries the blocks and counts.
    const before = await turnsCount();
    const inDm = await s.turnOf(s.sam, novaDm, novaId);
    expect(inDm.turn.onboarding?.skill?.name).toBe("onboarding");
    expect(inDm.turn.onboarding.personContext.agentName).toBe("Nova");
    expect(await turnsCount()).toBe(before + 1);

    // An agent chat Ana opens with Nova mid-interview carries none.
    const created = await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "something else entirely",
      }) as Promise<Res>,
    );
    const [chatEvent] = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgA}`, created.message.id],
    );
    expect(chatEvent, "Nova's turn in the agent chat").toBeDefined();
    expect(chatEvent!.payload.turn.onboarding).toBeUndefined();
    expect(await turnsCount()).toBe(before + 1);

    // A team bot's turn for Ana carries none.
    const scout = await s.turnOf(s.sam, s.samDm, s.scoutId);
    expect(scout.turn.onboarding).toBeUndefined();

    // An interview turn carries the skill as it is, without the after-save note.
    expect(inDm.turn.onboarding.skill.text.startsWith(ONBOARDING_AFTER_SAVE_NOTE)).toBe(false);

    // Once the row is done and its after-save window has passed, Ana's next DM turn carries none.
    await s.su.query(
      `update app.agent_onboarding set status = 'done', turns = 0,
         completed_at = now() - make_interval(hours => $2::int + 1) where agent_id = $1`,
      [novaId, ONBOARDING_LIMITS.afterSaveHours],
    );
    const after = await s.turnOf(s.sam, novaDm, novaId);
    expect(after.turn.onboarding).toBeUndefined();
    expect(await turnsCount()).toBe(0);
  });

  it("after Save, the owner's next DM turns still carry the skill's After Save steps, for a bounded number of turns (WR-01)", async () => {
    await s.su.query(
      "update app.agent_onboarding set status = 'running', turns = 7, completed_at = null, conversation_id = $2 where agent_id = $1",
      [novaId, novaDm],
    );
    // The save path: the owner's profile save completes the interview.
    const completed = await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      completeOnboarding(tx, core(), { agentId: novaId, ownerUserId: s.samId }),
    );
    expect(completed).toBe(true);
    expect(await turnsCount()).toBe(0);

    // The first owner turn after Save carries the skill, led by the after-save note, and the person's context.
    const first = await s.turnOf(s.sam, novaDm, novaId);
    const block = first.turn.onboarding;
    expect(block?.skill?.name).toBe("onboarding");
    expect((block.skill.text as string).startsWith(ONBOARDING_AFTER_SAVE_NOTE)).toBe(true);
    expect(block.skill.text).toContain("## After Save");
    expect(block.personContext.agentName).toBe("Nova");
    expect(await turnsCount()).toBe(1);

    // An agent chat Ana opens after Save carries none (the window is the interview's conversation only).
    const created = await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "another topic" }) as Promise<Res>,
    );
    const [chatEvent] = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgA}`, created.message.id],
    );
    expect(chatEvent!.payload.turn.onboarding).toBeUndefined();
    expect(await turnsCount()).toBe(1);

    // The rest of the window still carries it; the turn after the window carries none, and the row stays done.
    for (let i = 2; i <= ONBOARDING_LIMITS.afterSaveTurns; i++) {
      const t = await s.turnOf(s.sam, novaDm, novaId);
      expect(String(t.turn.onboarding?.skill?.text).startsWith(ONBOARDING_AFTER_SAVE_NOTE)).toBe(true);
    }
    expect(await turnsCount()).toBe(ONBOARDING_LIMITS.afterSaveTurns);
    const later = await s.turnOf(s.sam, novaDm, novaId);
    expect(later.turn.onboarding).toBeUndefined();
    expect(await turnsCount()).toBe(ONBOARDING_LIMITS.afterSaveTurns);
    const [row] = await q("select status from app.agent_onboarding where agent_id = $1", [novaId]);
    expect(row!.status).toBe("done");
  });

  it("owner-only row: Ana reads it; Mia, Sam (admin), Leo (organization B) and a user-less session read nothing", async () => {
    const read = (organizationId: string, userId: string | null) =>
      core().db.withTenant(
        { organizationId, userId },
        async (tx) => (await tx.select({ id: agentOnboarding.id }).from(agentOnboarding)).length,
      );
    expect(await read(s.orgA, s.samId)).toBe(1);
    expect(await read(s.orgA, s.alexId)).toBe(0);
    expect(await read(s.orgA, s.victorId)).toBe(0);
    expect(await read(s.orgB, s.eveId)).toBe(0);
    expect(await read(s.orgA, null)).toBe(0);
  });
});

/**
 * 07.26-22 Task 2 (AGS4-01; D-03, D-11, D-13, D-43; T-0726-22-E, -D, -I): `/perfil` and `/profile` restart the
 * interview in the chat where the owner types them, and the interview stops by itself after 60 interview turns or 14
 * idle days (`onboarding.sweep` → `app.expire_onboarding`, one `onboarding.paused` notice saying how to resume).
 */
describe("/perfil restarts the interview where it is typed, and the interview stops by itself (07.26-22)", () => {
  const START_QUEUE = "agent.onboarding_start";
  const count = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]?.n ?? 0);
  const rowOf = async (agentId: string) =>
    (await q("select * from app.agent_onboarding where agent_id = $1", [agentId]))[0]!;
  const startJobs = (rowId: string) =>
    count("select count(*)::int as n from pgboss.job where name = $1 and data->>'onboardingId' = $2", [
      START_QUEUE,
      rowId,
    ]);
  const auditsOf = (action: string, agentId: string) =>
    q(
      "select actor_kind, actor_id, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at",
      [action, agentId],
    );
  const mentionOf = async (messageId: string, agentId: string) =>
    (
      await q(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${s.orgA}`, messageId, agentId],
      )
    )[0]?.payload as Json | undefined;
  const updatesOf = (userId: string) =>
    count(
      "select count(*)::int as n from app.stream_events where stream_id = $1 and type = 'onboarding.updated'",
      [`user:${userId}`],
    );
  const pausedOf = (userId: string) =>
    q(
      "select organization_id, agent_id, title, body, link_kind, link_conversation_id, source_ref_type, source_ref_id, dedupe_key from app.notices where user_id = $1 and kind = 'onboarding.paused' order by created_at",
      [userId],
    );
  const personal = async (who: typeof s.sam, name: string) => {
    const res = await ok(who.request("POST", "/api/v1/agents/personal", { name }) as Promise<Res>);
    await s.su.query("update app.agents set status = 'ready' where id = $1", [res.agent.id]);
    return { id: res.agent.id as string, dm: res.dmId as string };
  };

  let profile: string;
  let agentChat: string;

  it("Ana's exact '/perfil' in her agent chat with Nova restarts the row there, and that same turn carries her current PROFILE.md", async () => {
    // The row is done (above) and Ana has saved her profile.
    const scope = (
      await ok(
        s.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: novaId }) as Promise<Res>,
      )
    ).id as string;
    profile = "## Who you are\nAna, account manager.\n";
    await ok(
      s.sam.request("POST", `/api/v1/memory/scopes/${scope}/files`, {
        path: "PROFILE.md",
        content: profile,
      }) as Promise<Res>,
    );
    const before = await rowOf(novaId);
    expect(before.status).toBe("done");
    const jobs = await startJobs(before.id as string);

    const created = await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "/perfil" }) as Promise<Res>,
    );
    agentChat = created.message.conversationId as string;
    expect(agentChat).not.toBe(novaDm);
    // A normal message of Ana's.
    expect((await q("select body from app.messages where id = $1", [created.message.id]))[0]!.body).toBe(
      "/perfil",
    );
    const payload = await mentionOf(created.message.id as string, novaId);
    expect(payload?.turn.onboarding?.skill?.name).toBe("onboarding");
    expect(payload?.turn.onboarding.personContext.currentProfile).toBe(profile);

    expect(await rowOf(novaId)).toMatchObject({
      status: "running",
      runs: (before.runs as number) + 1,
      conversation_id: agentChat,
      turns: 1,
      completed_at: null,
    });
    const started = (await auditsOf("onboarding.started", novaId)).filter(
      (a) => (a.metadata as Json).trigger === "command",
    );
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ actor_kind: "user", actor_id: s.samId });
    expect(started[0]!.metadata).toEqual({ agentId: novaId, trigger: "command" });
    // D-43: the person's own message is the anchor; no start job.
    expect(await startJobs(before.id as string)).toBe(jobs);
  });

  it("a row in another conversation never gets blocks (Pitfall 14): Ana's next DM message carries none and does not count", async () => {
    const turn = await s.turnOf(s.sam, novaDm, novaId);
    expect(turn.turn.onboarding).toBeUndefined();
    expect(await rowOf(novaId)).toMatchObject({ conversation_id: agentChat, turns: 1 });
  });

  it("' /PROFILE ' (trimmed, any case) in the DM restarts it again, there", async () => {
    const before = await rowOf(novaId);
    const updates = await updatesOf(s.samId);
    const turn = await s.turnOf(s.sam, novaDm, novaId, { body: " /PROFILE " });
    expect(turn.turn.onboarding?.skill?.name).toBe("onboarding");
    expect(await rowOf(novaId)).toMatchObject({
      status: "running",
      runs: (before.runs as number) + 1,
      conversation_id: novaDm,
      turns: 1,
    });
    expect(
      (await auditsOf("onboarding.started", novaId)).filter(
        (a) => (a.metadata as Json).trigger === "command",
      ),
    ).toHaveLength(2);
    expect(await updatesOf(s.samId)).toBe(updates + 1);
  });

  it("'/perfil now' and a team bot's '/perfil' are normal messages", async () => {
    // Done, and past the after-save window (WR-01), so only the command could bring the blocks back.
    await s.su.query(
      "update app.agent_onboarding set status = 'done', completed_at = now() - interval '2 days' where agent_id = $1",
      [novaId],
    );
    const before = await rowOf(novaId);
    const now = await s.turnOf(s.sam, novaDm, novaId, { body: "/perfil now" });
    expect(now.turn.onboarding).toBeUndefined();
    expect(await rowOf(novaId)).toEqual(before);

    const finanzas = await s.newBot("Finanzas");
    await s.su.query("update app.agents set status = 'ready' where id = $1", [finanzas.id]);
    const team = await s.turnOf(s.sam, finanzas.dm, finanzas.id, { body: "/perfil" });
    expect(team.turn.onboarding).toBeUndefined();
    expect(
      await count("select count(*)::int as n from app.agent_onboarding where agent_id = $1", [finanzas.id]),
    ).toBe(0);
  });

  it("the last interview turn still carries blocks; the next carries none", async () => {
    const { maxTurns } = ONBOARDING_LIMITS;
    await s.su.query(
      "update app.agent_onboarding set status = 'running', turns = $3, conversation_id = $2, completed_at = null where agent_id = $1",
      [novaId, novaDm, maxTurns - 1],
    );
    // The row stops the blocks only once `turns >= ONBOARDING_LIMITS.maxTurns` (Phase 33 D-04: 60 turns).
    const last = await s.turnOf(s.sam, novaDm, novaId);
    expect(last.turn.onboarding?.skill?.name).toBe("onboarding");
    expect((await rowOf(novaId)).turns).toBe(maxTurns);

    const updates = await updatesOf(s.samId);
    const next = await s.turnOf(s.sam, novaDm, novaId);
    expect(next.turn.onboarding).toBeUndefined();
    expect(await rowOf(novaId)).toMatchObject({ status: "skipped", turns: maxTurns });
    const stopped = (await auditsOf("onboarding.skipped", novaId)).filter(
      (a) => (a.metadata as Json).reason === "turn_limit",
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.metadata).toEqual({ agentId: novaId, reason: "turn_limit" });
    expect(await pausedOf(s.samId)).toEqual([]);
    expect(await updatesOf(s.samId)).toBe(updates + 1);
  });

  let orion: { id: string; dm: string };

  it("the onboarding.sweep (app.expire_onboarding) turns rows idle 14 days into skipped and sends one onboarding.paused notice", async () => {
    // Nova: running in the DM, its last interview turn 15 days ago.
    await s.su.query(
      "update app.agent_onboarding set status = 'running', turns = 2, conversation_id = $2, started_at = now() - interval '16 days', last_turn_at = now() - interval '15 days' where agent_id = $1",
      [novaId, novaDm],
    );
    // Orion: started 13 days ago, no turn yet (untouched). Lyra: Leo's, organization B, 15 days.
    orion = await personal(s.sam, "Orion");
    await s.su.query(
      "update app.agent_onboarding set started_at = now() - interval '13 days' where agent_id = $1",
      [orion.id],
    );
    const lyra = await personal(s.eve, "Lyra");
    await s.su.query(
      "update app.agent_onboarding set started_at = now() - interval '15 days' where agent_id = $1",
      [lyra.id],
    );
    const nova = await rowOf(novaId);
    const anaUpdates = await updatesOf(s.samId);

    expect(await runOnboardingSweep(core())).toBe(2);

    expect((await rowOf(novaId)).status).toBe("skipped");
    expect((await rowOf(orion.id)).status).toBe("running");
    expect((await rowOf(lyra.id)).status).toBe("skipped");
    expect(await pausedOf(s.samId)).toEqual([
      {
        organization_id: s.orgA,
        agent_id: novaId,
        title: "Your interview with Nova is paused",
        body: "Type /profile in your chat with Nova to pick it up.",
        link_kind: "conversation",
        link_conversation_id: novaDm,
        source_ref_type: "conversation",
        source_ref_id: novaDm,
        dedupe_key: `onboarding.paused:${nova.id}:${nova.runs}`,
      },
    ]);
    const idle = (await auditsOf("onboarding.skipped", novaId)).filter(
      (a) => (a.metadata as Json).reason === "idle",
    );
    expect(idle).toHaveLength(1);
    expect(idle[0]!.metadata).toEqual({ agentId: novaId, reason: "idle" });
    expect(await updatesOf(s.samId)).toBe(anaUpdates + 1);

    // Leo's notice lives in organization B only.
    const leo = await pausedOf(s.eveId);
    expect(leo).toHaveLength(1);
    expect(leo[0]).toMatchObject({
      organization_id: s.orgB,
      agent_id: lyra.id,
      title: "Your interview with Lyra is paused",
      link_conversation_id: lyra.dm,
    });
    expect(
      await count(
        "select count(*)::int as n from app.notices where agent_id = $1 and organization_id <> $2",
        [lyra.id, s.orgB],
      ),
    ).toBe(0);

    // A second sweep writes nothing.
    expect(await runOnboardingSweep(core())).toBe(0);
    expect(await pausedOf(s.samId)).toHaveLength(1);
    expect(await pausedOf(s.eveId)).toHaveLength(1);
  });

  it("onboarding.sweep is an hourly tick with an empty payload whose worker is the sweep", async () => {
    const schedules: [string, string][] = [];
    registerOnboardingJobs({
      ...core(),
      jobs: {
        ...core().jobs,
        schedule: (queue: string, cron: string) => void schedules.push([queue, cron]),
        work: () => undefined,
      } as unknown as ReturnType<typeof core>["jobs"],
    });
    expect(schedules).toEqual([["onboarding.sweep", "17 * * * *"]]);

    await s.su.query(
      "update app.agent_onboarding set started_at = now() - interval '15 days' where agent_id = $1",
      [orion.id],
    );
    await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      core().jobs.sendInTx(tx, "onboarding.sweep", {}),
    );
    expect(await core().jobs.drain("onboarding.sweep")).toBe(1);
    expect((await rowOf(orion.id)).status).toBe("skipped");
    expect((await pausedOf(s.samId)).map((n) => n.title)).toEqual([
      "Your interview with Nova is paused",
      "Your interview with Orion is paused",
    ]);
  });
});
