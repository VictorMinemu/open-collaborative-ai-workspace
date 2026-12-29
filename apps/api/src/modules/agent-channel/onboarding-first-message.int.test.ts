import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { onboardingEventId } from "./onboarding-turns";

/**
 * Meeting 2026-12-28 ("first message lost"): the owner's first message to a new personal agent is never lost or ignored,
 * whichever comes first, the owner's message or the interview's own start.
 *
 * - The owner writes while the agent is still getting ready (the onboarding stage's waiting state, or the DM in v0.7.5):
 *   that message is the interview's first turn (it carries the interview), and the `agent.onboarding_start` job then adds
 *   nothing: no anchor card after the message (the stage would start its step after it and hide the message) and no
 *   second opening turn beside the owner's (one generation per conversation).
 * - The owner writes while the interview's first turn is running: the message waits in the private bot queue and is
 *   delivered, still carrying the interview, as soon as that turn ends.
 *
 * Real PostgreSQL, Redis and pg-boss; workers off, jobs run with `core.jobs.drain`.
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, creates her agents).
 */

let s: SandboxStack;

const QUEUE = "agent.onboarding_start";
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const anaId = () => s.samId;

async function drainStart(): Promise<number> {
  await s.su.query(
    "update pgboss.job set start_after = now() where name = $1 and state in ('created', 'retry')",
    [QUEUE],
  );
  return core().jobs.drain(QUEUE);
}

const rowOf = async (agentId: string) =>
  (await q("select * from app.agent_onboarding where agent_id = $1", [agentId]))[0]!;
const mentionsOf = (agentId: string) =>
  q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'agent'->>'id' = $2 order by seq",
    [`cell:${s.orgA}`, agentId],
  );
const turnsOf = (agentId: string) =>
  q("select event_id, message_id, origin_kind from app.agent_turns where agent_id = $1 order by created_at", [
    agentId,
  ]);
const messagesOf = (conversationId: string) =>
  q(
    "select m.id, m.seq, m.author_kind, m.body, c.kind as card_kind from app.messages m left join app.message_cards c on c.message_id = m.id where m.conversation_id = $1 order by m.seq",
    [conversationId],
  );

async function createPersonal(name: string): Promise<{ id: string; dm: string }> {
  const res = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name }) as Promise<Res>);
  return { id: res.agent.id as string, dm: res.dmId as string };
}

const post = async (conversationId: string, body: string) =>
  ok(s.sam.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }) as Promise<Res>);

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    "insert into app.bot_policies (organization_id, max_personal_bots_per_user) values ($1, 10) on conflict (organization_id) do update set max_personal_bots_per_user = 10",
    [s.orgA],
  );
  await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the owner's first message to a new personal agent is never lost (meeting 2026-12-28)", () => {
  it("Ana writes 'sí' while Nova is getting ready: that message is the interview's first turn, and the start job adds no anchor after it and no second opening", async () => {
    const nova = await createPersonal("Nova");
    expect((await rowOf(nova.id)).status).toBe("running");

    // The stage's waiting state: Nova still provisioning, the composer open, Ana answers first.
    const mine = await post(nova.dm, "sí");
    const delivered = await mentionsOf(nova.id);
    expect(delivered).toHaveLength(1);
    const first = delivered[0]!.payload as Json;
    expect(first.message.id).toBe(mine.id);
    expect(first.message.author).toMatchObject({ kind: "user", id: anaId() });
    expect(first.turn.onboarding?.skill?.name).toBe("onboarding");
    expect((await rowOf(nova.id)).turns).toBe(1);

    // The 5 s start job, while Nova still provisions, then the cell's ready and the jobs that follow.
    await drainStart();
    expect((await s.cell(`/agents/${nova.id}/status`, { status: "ready" })).status).toBe(200);
    await drainStart();
    await drainStart();

    // Ana's message is still the last word in the DM: no anchor card was posted after it.
    const messages = await messagesOf(nova.dm);
    expect(messages.map((m) => [m.author_kind, m.card_kind])).toEqual([["user", null]]);
    // One interview turn, on her message; never the anchor's turn beside it.
    expect(await mentionsOf(nova.id)).toHaveLength(1);
    const turns = await turnsOf(nova.id);
    expect(turns.map((t) => [t.origin_kind, t.message_id])).toEqual([["mention", mine.id]]);
    expect(turns.map((t) => t.event_id)).not.toContain(onboardingEventId((await rowOf(nova.id)).id, 1));
    expect(await rowOf(nova.id)).toMatchObject({ status: "running", turns: 1 });
    // Nothing is left queued to deliver later.
    expect(
      Number(
        (
          await q(
            "select count(*)::int as n from pgboss.job where name = $1 and state in ('created', 'retry')",
            [QUEUE],
          )
        )[0]?.n,
      ),
    ).toBe(0);
  });

  it("Ana writes 'sí' while the interview's first turn is running: it waits in the queue and is delivered, with the interview, when that turn ends", async () => {
    const lia = await createPersonal("Lia");
    expect((await s.cell(`/agents/${lia.id}/status`, { status: "ready" })).status).toBe(200);
    await drainStart();
    const opening = await turnsOf(lia.id);
    expect(opening).toHaveLength(1);
    expect(opening[0]!.origin_kind).toBe("onboarding");

    const mine = await post(lia.dm, "sí");
    // Queued behind the running opening turn, not dropped.
    expect(await q("select state from app.bot_chat_queue where message_id = $1", [mine.id])).toEqual([
      { state: "queued" },
    ]);
    expect(await mentionsOf(lia.id)).toHaveLength(1);

    // The opening turn ends: her message is delivered as the next interview turn.
    await finishFixtureTurns(s.stack, s.su, lia.dm, lia.id);
    const events = await mentionsOf(lia.id);
    expect(events).toHaveLength(2);
    const next = events[1]!.payload as Json;
    expect(next.message.id).toBe(mine.id);
    expect(next.turn.onboarding?.skill?.name).toBe("onboarding");
    expect(await q("select state from app.bot_chat_queue where message_id = $1", [mine.id])).toEqual([
      { state: "dispatched" },
    ]);
    expect(await rowOf(lia.id)).toMatchObject({ status: "running", turns: 2 });
  });
});
