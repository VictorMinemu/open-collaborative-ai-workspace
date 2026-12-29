import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * Phase 35 D-21: the interview speaks the owner's language from its first message. Every path that starts an interview
 * carries the owner's locale: the create (hero one-tap, Today's typed path, every create button) and the offer's
 * `start` send the browser's tag; without one the person's saved language (their dictation language) is used; a
 * `/perfil` restart keeps the run's language, and the Spanish command itself says Spanish when nothing else does. The
 * start card and the first turn's message are then in that language; English stays English.
 *
 * Real PostgreSQL, Redis and pg-boss; workers off, jobs run with `core.jobs.drain`.
 * Cast (on `startSandboxStack`): Ana = `s.sam` (Spanish), Mia = `s.alex` (English), both standard members.
 */

let s: SandboxStack;

const QUEUE = "agent.onboarding_start";
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

const ES_TITLE = "Conociéndote";
const EN_TITLE = "Getting to know you";

async function drainStart(): Promise<number> {
  await s.su.query(
    "update pgboss.job set start_after = now() where name = $1 and state in ('created', 'retry')",
    [QUEUE],
  );
  return core().jobs.drain(QUEUE);
}

const rowOf = async (agentId: string) =>
  (await q("select * from app.agent_onboarding where agent_id = $1", [agentId]))[0]!;

/** `who` creates a personal agent named `name` (with `body` extra fields), the cell reports it ready, the job runs. */
async function createAndStart(
  who: typeof s.sam,
  name: string,
  body: Json = {},
): Promise<{ id: string; dm: string; card: Json; turn: Json }> {
  const res = await ok(who.request("POST", "/api/v1/agents/personal", { name, ...body }) as Promise<Res>);
  const id = res.agent.id as string;
  const dm = res.dmId as string;
  expect((await s.cell(`/agents/${id}/status`, { status: "ready" })).status).toBe(200);
  await drainStart();
  const [card] = await q(
    "select m.id, m.body, c.title from app.messages m join app.message_cards c on c.message_id = m.id where m.conversation_id = $1 and c.kind = 'generic'",
    [dm],
  );
  expect(card, "the start card").toBeDefined();
  const [ev] = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
    [`cell:${s.orgA}`, card!.id],
  );
  expect(ev, "the first interview turn").toBeDefined();
  return { id, dm, card: card!, turn: ev!.payload as Json };
}

const setDictationLanguage = async (userId: string, language: string | null) => {
  await s.su.query("delete from app.dictation_user_preferences where user_id = $1", [userId]);
  if (language)
    await s.su.query(
      "insert into app.dictation_user_preferences (organization_id, user_id, language) values ($1, $2, $3)",
      [s.orgA, userId, language],
    );
};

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

describe("the interview speaks the owner's language from its first message (D-21)", () => {
  it("Ana's browser says es-ES: the start card and the first turn's message are Spanish, and the turn carries es-ES", async () => {
    const nova = await createAndStart(s.sam, "Nova", { locale: "es-ES" });
    expect((await rowOf(nova.id)).locale).toBe("es-ES");
    expect(nova.card.title).toBe(ES_TITLE);
    expect(nova.card.body).toBe(
      "Conociéndote — Nova te hará unas preguntas para prepararse. Puedes saltarte cualquiera de ellas.",
    );
    // The model answers this message first: it is the Spanish sentence, with the owner's language beside it.
    expect(nova.turn.message.text).toBe(nova.card.body);
    expect(nova.turn.turn.onboarding.personContext.locale).toBe("es-ES");
  });

  it("no browser tag: Ana's saved dictation language (es) decides, never English by default", async () => {
    await setDictationLanguage(s.samId, "es");
    try {
      const lia = await createAndStart(s.sam, "Lia");
      expect((await rowOf(lia.id)).locale).toBe("es");
      expect(lia.card.title).toBe(ES_TITLE);
      expect(lia.turn.turn.onboarding.personContext.locale).toBe("es");
      // A browser tag still wins over the saved language.
      const sol = await createAndStart(s.sam, "Sol", { locale: "en-GB" });
      expect((await rowOf(sol.id)).locale).toBe("en-GB");
      expect(sol.card.title).toBe(EN_TITLE);
    } finally {
      await setDictationLanguage(s.samId, null);
    }
  });

  it("English control: Mia's en-US browser gets the English card and en-US on the turn", async () => {
    const max = await createAndStart(s.alex, "Max", { locale: "en-US" });
    expect(max.card.title).toBe(EN_TITLE);
    expect(max.card.body).toBe(
      "Getting to know you — Max will ask a few questions to set itself up. You can skip any of them.",
    );
    expect(max.turn.turn.onboarding.personContext.locale).toBe("en-US");
  });

  it("the offer's start sends the browser tag: an agent from before the interview gets a Spanish start card", async () => {
    const res = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Rio" }) as Promise<Res>);
    const rio = { id: res.agent.id as string, dm: res.dmId as string };
    // An agent from before 07.26: no interview row, the one-time offer stands.
    await s.su.query("delete from app.agent_onboarding where agent_id = $1", [rio.id]);
    await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
    expect((await s.cell(`/agents/${rio.id}/status`, { status: "ready" })).status).toBe(200);
    await ok(
      s.sam.request("POST", `/api/v1/agents/${rio.id}/onboarding`, {
        action: "start",
        locale: "es-MX",
      }) as Promise<Res>,
    );
    await drainStart();
    const [card] = await q(
      "select c.title from app.messages m join app.message_cards c on c.message_id = m.id where m.conversation_id = $1 and c.kind = 'generic'",
      [rio.dm],
    );
    expect(card?.title).toBe(ES_TITLE);
  });

  it("'/perfil' keeps the run's language, and on a run with none the Spanish command says Spanish", async () => {
    const nova = (
      await q("select id from app.agents where name = 'Nova' and owner_user_id = $1", [s.samId])
    )[0]!;
    const novaDm = (await rowOf(nova.id as string)).conversation_id as string;
    await s.su.query(
      "update app.agent_onboarding set status = 'done', completed_at = now() - interval '2 days' where agent_id = $1",
      [nova.id],
    );
    const kept = await s.turnOf(s.sam, novaDm, nova.id as string, { body: "/perfil" });
    expect(kept.turn.onboarding.personContext.locale).toBe("es-ES");
    expect((await rowOf(nova.id as string)).locale).toBe("es-ES");

    // A run that never had a language (an interview from before D-21) and no saved language.
    await s.su.query(
      "update app.agent_onboarding set status = 'done', locale = null, completed_at = now() - interval '2 days' where agent_id = $1",
      [nova.id],
    );
    await s.su.query("delete from app.agent_usage_daily");
    const filled = await s.turnOf(s.sam, novaDm, nova.id as string, { body: "/perfil" });
    expect(filled.turn.onboarding.personContext.locale).toBe("es");
    expect((await rowOf(nova.id as string)).locale).toBe("es");
  });
});
