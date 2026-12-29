import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { endInterviewForTest } from "../../testing-onboarding";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.26-22 Task 1 (AGS4-01; D-01, D-02, D-13, D-44, D-60; T-0726-22-E, -I, -R): the owner's onboarding routes.
 * `GET /api/v1/agents/:id/onboarding` reads the interview's state and `POST` starts it from the one-time offer or
 * declines the offer, from any client. Only the agent's owner: another member, an admin and another organization get
 * the same 404 as a missing agent, and so does a team bot. Every change pushes `onboarding.updated { agentId }` on the
 * owner's `user:` stream and nowhere else. Real PostgreSQL, Redis and pg-boss (workers off).
 *
 * Phase 35-27 (D-16, D-18, D-20): the owner's `skip` before any confirmed `PROFILE.md` (the first interview) answers 409
 * `interview_required`, changes nothing and leaves one committed `onboarding.skip_refused` audit; a re-run after a
 * confirmed profile can still be ended. Refusing the skip never blocks the agent: whatever its interview's state, its
 * owner's turns and chats (titles, archive) work as before.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owns Nova, Orion, Vega and the rest), Mia = `s.alex` (another
 * member), Sam (admin) = `s.victor`, Leo = `s.eve` (organization B). Finanzas is a team bot Sam creates.
 */

let s: SandboxStack;
let nova: { id: string; dm: string };
let finanzas: { id: string; dm: string };

const START_QUEUE = "agent.onboarding_start";
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const count = async (text: string, values: unknown[] = []) => Number((await q(text, values))[0]?.n ?? 0);
const anaId = () => s.samId;
const route = (agentId: string) => `/api/v1/agents/${agentId}/onboarding`;

const rowOf = async (agentId: string) =>
  (await q("select * from app.agent_onboarding where agent_id = $1", [agentId]))[0];
const rowsOf = (agentId: string) =>
  count("select count(*)::int as n from app.agent_onboarding where agent_id = $1", [agentId]);
const startJobsOf = (rowId: string) =>
  q("select singleton_key, data from pgboss.job where name = $1 and data->>'onboardingId' = $2", [
    START_QUEUE,
    rowId,
  ]);
const auditsOf = (action: string, agentId: string) =>
  q(
    "select actor_kind, actor_id, resource_type, resource_id, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at",
    [action, agentId],
  );
const onboardingEvents = () =>
  q("select stream_id, payload from app.stream_events where type = 'onboarding.updated' order by seq");
const refusalsOf = (agentId: string) =>
  q(
    "select actor_kind, actor_id, user_id, agent_id, resource_type, result, metadata from app.audit_events where action = 'onboarding.skip_refused' and resource_id = $1 order by occurred_at",
    [agentId],
  );

/** Ana's skip on `agentId`: the closed 409, with no `onboarding.updated` anywhere and the row exactly as it was. */
async function expectSkipRefused(agentId: string): Promise<void> {
  const before = await rowOf(agentId);
  await expectNoUpdate(async () => {
    const res = await s.sam.request("POST", route(agentId), { action: "skip" });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe("interview_required");
  });
  expect(await rowOf(agentId)).toEqual(before);
}

/** The one refused-skip audit of `agentId`: Ana's, denied, ids and the row's status only. */
async function expectOneRefusal(agentId: string, status: string | null): Promise<void> {
  const refused = await refusalsOf(agentId);
  expect(refused).toHaveLength(1);
  expect(refused[0]).toMatchObject({
    actor_kind: "user",
    actor_id: anaId(),
    user_id: anaId(),
    agent_id: agentId,
    resource_type: "agent",
    result: "denied",
  });
  expect(refused[0]!.metadata).toEqual({ agentId, status });
}

/** A confirmed profile (D-20): Ana's own `PROFILE.md` in her personal scope with `agentId`, written as Ana. */
async function confirmProfile(agentId: string): Promise<void> {
  const scope = await ok(
    s.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId }) as Promise<Res>,
  );
  await ok(
    s.sam.request("POST", `/api/v1/memory/scopes/${scope.id as string}/files`, {
      path: "PROFILE.md",
      content: "# Ana\n\n## Work\n\nPlans the team's week.\n",
    }) as Promise<Res>,
  );
}

async function createPersonal(name: string): Promise<{ id: string; dm: string }> {
  const res = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name }) as Promise<Res>);
  const id = res.agent.id as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [id]);
  return { id, dm: res.dmId as string };
}

/** An agent Ana created before 07.26: no interview row and no start job. */
async function rowless(name: string): Promise<{ id: string; dm: string }> {
  const agent = await createPersonal(name);
  const row = await rowOf(agent.id);
  await s.su.query("delete from pgboss.job where name = $1 and data->>'onboardingId' = $2", [
    START_QUEUE,
    row!.id,
  ]);
  await s.su.query("delete from app.agent_onboarding where id = $1", [row!.id]);
  return agent;
}

/** Runs `fn` and expects exactly one new `onboarding.updated { agentId }`, on Ana's own `user:` stream. */
async function expectOneUpdate(agentId: string, fn: () => Promise<unknown>): Promise<void> {
  const before = (await onboardingEvents()).length;
  await fn();
  const added = (await onboardingEvents()).slice(before);
  expect(added).toEqual([{ stream_id: `user:${anaId()}`, payload: { agentId } }]);
  expect(Object.keys(added[0]!.payload as Json)).toEqual(["agentId"]);
}

/** Runs `fn` and expects no new `onboarding.updated` anywhere. */
async function expectNoUpdate(fn: () => Promise<unknown>): Promise<void> {
  const before = (await onboardingEvents()).length;
  await fn();
  expect((await onboardingEvents()).length).toBe(before);
}

beforeAll(async () => {
  s = await startSandboxStack();
  // Ana owns more personal agents here than the default limit of 3.
  await s.su.query(
    "insert into app.bot_policies (organization_id, max_personal_bots_per_user) values ($1, 20) on conflict (organization_id) do update set max_personal_bots_per_user = 20",
    [s.orgA],
  );
  nova = await createPersonal("Nova");
  finanzas = await s.newBot("Finanzas");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("GET /agents/:id/onboarding (D-02, D-60)", () => {
  it("as Ana → {status, conversationId, offered}, never cached", async () => {
    const res = await fetch(`${s.stack.baseUrl}${route(nova.id)}`, {
      headers: { origin: WEB_ORIGIN, cookie: s.sam.cookieHeader },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "running", conversationId: nova.dm, offered: false });
  });

  it("as Mia, Sam (admin) or Leo (organization B) → 404, for every action, and the row is unchanged", async () => {
    const before = await rowOf(nova.id);
    const audits = await count("select count(*)::int as n from app.audit_events where resource_id = $1", [
      nova.id,
    ]);
    await expectNoUpdate(async () => {
      for (const who of [s.alex, s.victor, s.eve]) {
        const read = await who.request("GET", route(nova.id));
        expect(read.status).toBe(404);
        expect(codeOf(read)).toBe("not_found");
        for (const action of ["start", "skip", "decline"]) {
          const res = await who.request("POST", route(nova.id), { action });
          expect(res.status, `${action}`).toBe(404);
          expect(codeOf(res)).toBe("not_found");
        }
      }
    });
    expect(await rowOf(nova.id)).toEqual(before);
    expect(
      await count("select count(*)::int as n from app.audit_events where resource_id = $1", [nova.id]),
    ).toBe(audits);
  });

  it("a team bot → 404 for its own user too (an interview is a personal agent's)", async () => {
    expect((await s.sam.request("GET", route(finanzas.id))).status).toBe(404);
    expect((await s.victor.request("GET", route(finanzas.id))).status).toBe(404);
    for (const action of ["start", "skip", "decline"]) {
      expect((await s.sam.request("POST", route(finanzas.id), { action, locale: "es-ES" })).status).toBe(404);
    }
    expect(await rowsOf(finanzas.id)).toBe(0);
  });

  it("for an agent Ana created before 07.26 (no row) offered is true until she acts", async () => {
    const orion = await rowless("Orion");
    expect(await ok(s.sam.request("GET", route(orion.id)) as Promise<Res>)).toEqual({
      status: null,
      conversationId: null,
      offered: true,
    });
    // Reading writes nothing.
    expect(await rowsOf(orion.id)).toBe(0);
  });
});

describe("POST /agents/:id/onboarding (D-01, D-13, D-44, D-60)", () => {
  it("{action:'start', locale:'es-ES'} creates the row running in the agent's first chat (D-60), enqueues the start job and audits onboarding.started {trigger:'offer'}", async () => {
    const orion = await rowless("Orion II");
    let state: Json = {};
    await expectOneUpdate(orion.id, async () => {
      state = await ok(
        s.sam.request("POST", route(orion.id), { action: "start", locale: "es-ES" }) as Promise<Res>,
      );
    });
    expect(state).toEqual({ status: "running", conversationId: orion.dm, offered: false });

    const row = await rowOf(orion.id);
    expect(row).toMatchObject({
      owner_user_id: anaId(),
      status: "running",
      conversation_id: orion.dm,
      locale: "es-ES",
      runs: 1,
      turns: 0,
    });
    const jobs = await startJobsOf(row!.id as string);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.singleton_key).toBe(`onboarding:${row!.id}:1`);
    expect(jobs[0]!.data).toEqual({ organizationId: s.orgA, onboardingId: row!.id, userId: anaId() });
    const offered = (await auditsOf("onboarding.started", orion.id)).filter(
      (a) => (a.metadata as Json).trigger === "offer",
    );
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ actor_kind: "user", actor_id: anaId(), resource_type: "agent" });
    expect(offered[0]!.metadata).toEqual({ agentId: orion.id, trigger: "offer" });

    // A second identical POST changes nothing: one row, one job, one audit, no event.
    await expectNoUpdate(async () => {
      expect(
        await ok(
          s.sam.request("POST", route(orion.id), { action: "start", locale: "es-ES" }) as Promise<Res>,
        ),
      ).toEqual(state);
    });
    expect(await rowsOf(orion.id)).toBe(1);
    expect(await rowOf(orion.id)).toMatchObject({ runs: 1, status: "running" });
    expect(await startJobsOf(row!.id as string)).toHaveLength(1);
    expect(
      (await auditsOf("onboarding.started", orion.id)).filter(
        (a) => (a.metadata as Json).trigger === "offer",
      ),
    ).toHaveLength(1);
  });

  it("{action:'decline'} records skipped (offer gone for good), audited, no job", async () => {
    const vega = await rowless("Vega");
    let state: Json = {};
    await expectOneUpdate(vega.id, async () => {
      state = await ok(s.sam.request("POST", route(vega.id), { action: "decline" }) as Promise<Res>);
    });
    expect(state).toEqual({ status: "skipped", conversationId: vega.dm, offered: false });
    const row = await rowOf(vega.id);
    expect(row).toMatchObject({ status: "skipped", conversation_id: vega.dm, runs: 1, turns: 0 });
    expect(await startJobsOf(row!.id as string)).toEqual([]);
    const skipped = await auditsOf("onboarding.skipped", vega.id);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ actor_kind: "user", actor_id: anaId(), resource_type: "agent" });
    expect(skipped[0]!.metadata).toEqual({ agentId: vega.id, reason: "declined" });

    // A later read still says the offer is gone; declining again changes nothing, and a skip is refused (35 D-16).
    expect(await ok(s.sam.request("GET", route(vega.id)) as Promise<Res>)).toMatchObject({ offered: false });
    await expectNoUpdate(async () => {
      await ok(s.sam.request("POST", route(vega.id), { action: "decline" }) as Promise<Res>);
    });
    await expectSkipRefused(vega.id);
    expect(await auditsOf("onboarding.skipped", vega.id)).toHaveLength(1);
    await expectOneRefusal(vega.id, "skipped");
  });

  it("{action:'skip'} on a running first interview → 409 interview_required, the row unchanged, one committed onboarding.skip_refused; Ana's next message still carries the interview (35 D-16)", async () => {
    await expectSkipRefused(nova.id);
    expect(await rowOf(nova.id)).toMatchObject({ status: "running" });
    expect(await auditsOf("onboarding.skipped", nova.id)).toHaveLength(0);
    await expectOneRefusal(nova.id, "running");

    const turn = await s.turnOf(s.sam, nova.dm, nova.id);
    expect(turn.turn.onboarding).toBeDefined();
  });

  it("{action:'skip'} on an agent with no row → 409, no row created, the one-time offer still stands and can be declined (35 D-16, D-18)", async () => {
    const lyra = await rowless("Lyra");
    await expectSkipRefused(lyra.id);
    expect(await rowsOf(lyra.id)).toBe(0);
    expect(await ok(s.sam.request("GET", route(lyra.id)) as Promise<Res>)).toEqual({
      status: null,
      conversationId: null,
      offered: true,
    });
    await expectOneRefusal(lyra.id, null);

    // "Not now" (D-18) still declines the offer for good.
    await expectOneUpdate(lyra.id, async () => {
      expect(await ok(s.sam.request("POST", route(lyra.id), { action: "decline" }) as Promise<Res>)).toEqual({
        status: "skipped",
        conversationId: lyra.dm,
        offered: false,
      });
    });
    expect((await auditsOf("onboarding.skipped", lyra.id)).map((a) => a.metadata)).toEqual([
      { agentId: lyra.id, reason: "declined" },
    ]);
  });

  it("{action:'skip'} on a done row with no confirmed profile → 409 and one refused audit with status done", async () => {
    const atlas = await createPersonal("Atlas");
    expect(await endInterviewForTest(s.su, atlas.id, "done")).toBe("done");
    await expectSkipRefused(atlas.id);
    await expectOneRefusal(atlas.id, "done");
  });

  it("a re-run after a confirmed profile can still be ended by its owner: skip → skipped, audited as before, no refusal (35 D-20)", async () => {
    const cora = await createPersonal("Cora");
    await confirmProfile(cora.id);
    expect(await endInterviewForTest(s.su, cora.id, "done")).toBe("done");
    // The re-run (the same restart `/perfil` and the offer's start make).
    await ok(s.sam.request("POST", route(cora.id), { action: "start" }) as Promise<Res>);
    expect(await rowOf(cora.id)).toMatchObject({ status: "running", runs: 2 });

    let state: Json = {};
    await expectOneUpdate(cora.id, async () => {
      state = await ok(s.sam.request("POST", route(cora.id), { action: "skip" }) as Promise<Res>);
    });
    expect(state).toEqual({ status: "skipped", conversationId: cora.dm, offered: false });
    expect((await auditsOf("onboarding.skipped", cora.id)).map((a) => a.metadata)).toEqual([
      { agentId: cora.id, reason: "skipped" },
    ]);
    expect(await refusalsOf(cora.id)).toEqual([]);
    const turn = await s.turnOf(s.sam, cora.dm, cora.id);
    expect(turn.turn.onboarding).toBeUndefined();
  });

  it("start after the interview ended restarts it (runs + 1) with a new start job", async () => {
    expect(await endInterviewForTest(s.su, nova.id)).toBe("skipped");
    const before = await rowOf(nova.id);
    await expectOneUpdate(nova.id, async () => {
      expect(await ok(s.sam.request("POST", route(nova.id), { action: "start" }) as Promise<Res>)).toEqual({
        status: "running",
        conversationId: nova.dm,
        offered: false,
      });
    });
    const row = await rowOf(nova.id);
    expect(row).toMatchObject({ status: "running", runs: (before!.runs as number) + 1, turns: 0 });
    // No locale given: the stored one stays.
    expect(row!.locale).toBe(before!.locale);
    expect((await startJobsOf(row!.id as string)).map((j) => j.singleton_key)).toContain(
      `onboarding:${row!.id}:${row!.runs}`,
    );
  });

  it("a locale the contract refuses → 400 and nothing is written", async () => {
    const vela = await rowless("Vela");
    await expectNoUpdate(async () => {
      const res = await s.sam.request("POST", route(vela.id), { action: "start", locale: "en_US!" });
      expect(res.status).toBe(400);
      const unknown = await s.sam.request("POST", route(vela.id), { action: "restart" });
      expect(unknown.status).toBe(400);
    });
    expect(await rowsOf(vela.id)).toBe(0);
  });

  it("as Mia, Sam (admin) or Leo, a skip is still the one 404 and writes no refused audit", async () => {
    for (const who of [s.alex, s.victor, s.eve]) {
      const res = await who.request("POST", route(nova.id), { action: "skip" });
      expect(res.status).toBe(404);
      expect(codeOf(res)).toBe("not_found");
    }
    expect(await refusalsOf(nova.id)).toHaveLength(1);
    expect(await refusalsOf(finanzas.id)).toEqual([]);
  });

  it("onboarding.updated only ever went to Ana's user: stream (never org:, Mia's stream or a conversation)", async () => {
    const streams = new Set((await onboardingEvents()).map((e) => e.stream_id));
    expect([...streams]).toEqual([`user:${anaId()}`]);
  });
});

describe("refusing the skip never blocks the agent (35 D-16, D-18, D-20)", () => {
  /**
   * Agents whose interview is already over (ended by the system, done with a profile) and one created before 07.26 (no
   * row): the owner's skip answers as the rule says, and the agent keeps working, its turns carry no interview and its
   * chats are created, renamed, archived and brought back (ADR-0156) as before.
   */
  it("system-ended, done and row-less agents: turns without the interview and chats that name and archive", async () => {
    const juno = await createPersonal("Juno");
    expect(await endInterviewForTest(s.su, juno.id)).toBe("skipped");
    const mira = await createPersonal("Mira");
    await confirmProfile(mira.id);
    expect(await endInterviewForTest(s.su, mira.id, "done")).toBe("done");
    const pax = await rowless("Pax");

    for (const [agent, refused] of [
      [juno, true],
      [mira, false],
      [pax, true],
    ] as const) {
      const before = await rowOf(agent.id);
      const res = await s.sam.request("POST", route(agent.id), { action: "skip" });
      if (refused) {
        expect(res.status).toBe(409);
        expect(codeOf(res)).toBe("interview_required");
      } else {
        expect(res.status).toBe(200);
      }
      expect(await rowOf(agent.id)).toEqual(before);

      // No interview question: a done row's first turns carry only the after-save note (Phase 33 WR-01).
      const turn = await s.turnOf(s.sam, agent.dm, agent.id);
      if (agent === mira) {
        expect(String(turn.turn.onboarding?.skill?.text ?? "")).toMatch(
          /^Tandem note: the person pressed Save/,
        );
      } else {
        expect(turn.turn.onboarding).toBeUndefined();
      }

      const created = await ok(
        s.sam.request("POST", `/api/v1/agents/${agent.id}/chats`, {
          body: "Plan the trip to Lisbon",
        }) as Promise<Res>,
      );
      const chatId = created.chat.id as string;
      expect(
        await ok(
          s.sam.request("PATCH", `/api/v1/agent-chats/${chatId}`, { title: "Lisbon trip" }) as Promise<Res>,
        ),
      ).toMatchObject({ id: chatId, title: "Lisbon trip", titleSource: "user", archived: false });
      expect(
        await ok(s.sam.request("PATCH", `/api/v1/agent-chats/${chatId}`, { archived: true }) as Promise<Res>),
      ).toMatchObject({ archived: true });
      const archived = await ok(
        s.sam.request("GET", `/api/v1/agents/${agent.id}/chats?archived=true`) as Promise<Res>,
      );
      expect((archived.chats as Json[]).map((c) => c.id)).toEqual([chatId]);
      expect(
        await ok(
          s.sam.request("PATCH", `/api/v1/agent-chats/${chatId}`, { archived: false }) as Promise<Res>,
        ),
      ).toMatchObject({ archived: false });
      const active = await ok(s.sam.request("GET", `/api/v1/agents/${agent.id}/chats`) as Promise<Res>);
      expect([...(active.pinned as Json[]), ...(active.chats as Json[])].map((c) => c.id)).toContain(chatId);
    }
    expect(await rowsOf(pax.id)).toBe(0);
    expect(await refusalsOf(mira.id)).toEqual([]);
  });
});
