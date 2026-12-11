import { agentOnboarding } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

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

    // Once the row is done, Ana's next DM turn carries none.
    await s.su.query(
      "update app.agent_onboarding set status = 'done', completed_at = now() where agent_id = $1",
      [novaId],
    );
    const after = await s.turnOf(s.sam, novaDm, novaId);
    expect(after.turn.onboarding).toBeUndefined();
    expect(await turnsCount()).toBe(before + 1);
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
