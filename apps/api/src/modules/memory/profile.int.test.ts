import { PROFILE_SENTENCES, type ProfileSectionsValue, renderProfileMarkdown } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { onboardingEventId } from "../agent-channel/onboarding-turns";

/**
 * 07.26-10 Task 2 (AGS4-01; D-06, D-07, D-47, D-54, D-56, D-61): Nova (Ana's personal agent) proposes Ana's profile
 * from its onboarding turn; the proposal is a `memory.profile` request with a platform-owned `profile` card only Ana
 * sees the content of and only Ana can save. Her Save writes `PROFILE.md` at the root of her private scope with Nova AS
 * Ana and closes the interview. Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, creates Nova), Mia = `s.alex` (another member), Sam
 * (admin) = `s.victor`, Leo = `s.eve` (organization B).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let rowId: string;
let eventId: string;
let approvalId: string;
let cardMessageId: string;
let scopeId: string;
let fileId: string;

const QUEUE = "agent.onboarding_start";
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const anaId = () => s.samId;

const SECTIONS: ProfileSectionsValue = {
  whoYouAre: "Ana, account manager in Sales.",
  whatYouDo: "Runs renewals for the Iberia accounts.",
  toolsYouUse: "Holded, Gmail and the CRM.",
  howToTalkToYou: "Short answers, Spanish first.",
  onMyOwn: "Draft replies and summaries.",
  alwaysAskFirst: "Anything sent to a customer.",
  goals: "Close Q4 renewals early.",
};

const propose = (body: Json) => s.cell("/profile/propose", body);
const save = (
  who: { request: (m: string, p: string, b?: unknown) => Promise<Res> },
  id: string,
  body: Json,
) => who.request("POST", `/api/v1/memory/profile-proposals/${id}/save`, body);
const requestOf = async (id: string) =>
  (await q("select * from app.approval_requests where id = $1", [id]))[0]!;

/** The card of `messageId` as `who` sees it in the DM's REST snapshot (null when it is not there). */
async function cardAs(who: { request: (m: string, p: string) => Promise<Res> }, messageId: string) {
  const page = await ok(who.request("GET", `/api/v1/conversations/${novaDm}/messages`));
  const msg = (page.messages as Json[]).find((m) => m.id === messageId);
  return (msg?.card ?? null) as Json | null;
}

async function drainAll(): Promise<void> {
  const names = await q("select distinct name from pgboss.job where state in ('created', 'retry')");
  await s.su.query("update pgboss.job set start_after = now() where state in ('created', 'retry')");
  for (const { name } of names) {
    try {
      await core().jobs.drain(name as Parameters<ReturnType<typeof core>["jobs"]["drain"]>[0]);
    } catch {
      // A queue without a handler in this stack: nothing of this file's.
    }
  }
}

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("delete from pgboss.job where name = $1", [QUEUE]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  novaDm = nova.dmId;
  rowId = (await q("select id from app.agent_onboarding where agent_id = $1", [novaId]))[0]!.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("update pgboss.job set start_after = now() where name = $1", [QUEUE]);
  expect(await core().jobs.drain(QUEUE)).toBeGreaterThanOrEqual(1);
  eventId = onboardingEventId(rowId, 1);
  const [turn] = await q("select tools from app.agent_turns where event_id = $1", [eventId]);
  expect(turn?.tools).toContain("ocw_profile_propose");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("Nova proposes Ana's profile (D-06, D-07)", () => {
  it("Nova's turn calls /profile/propose with seven sections and agentName 'Nova' → one memory.profile request approvable only by Ana", async () => {
    const res = await propose({ eventId, agentName: "Nova", sections: SECTIONS });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
    approvalId = res.body!.approvalId;
    cardMessageId = res.body!.messageId;

    const reqs = await q("select * from app.approval_requests where kind = 'memory.profile'");
    expect(reqs).toHaveLength(1);
    const req = reqs[0]!;
    expect(req).toMatchObject({
      id: approvalId,
      requested_by_agent_id: novaId,
      requested_for_user_id: anaId(),
      status: "pending",
      card_message_id: cardMessageId,
    });
    expect(req.action_hash).toMatch(/^[0-9a-f]{64}$/u);
    const days = (new Date(req.expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);

    const [p] = await q("select * from app.memory_proposals where id = $1", [req.resource_id]);
    expect(p).toMatchObject({
      path: "PROFILE.md",
      op: "create",
      base_version: null,
      reason: "Nova",
      tainted: false,
      requested_for_user_id: anaId(),
      content: renderProfileMarkdown(SECTIONS),
    });
    scopeId = p!.scope_id;

    const [card] = await q(
      "select c.kind, c.title, c.platform_owned, c.actions, m.body from app.message_cards c join app.messages m on m.id = c.message_id where c.message_id = $1",
      [cardMessageId],
    );
    expect(card).toMatchObject({ kind: "profile", title: "This is what I understood", platform_owned: true });
    // No in-place Approve (D-61): only the card's Save decides.
    expect((card!.actions as Json[]).filter((a) => a.kind === "approve")).toEqual([]);
    const text = JSON.stringify(card);
    for (const v of Object.values(SECTIONS)) expect(text).not.toContain(v);
  });

  it("the per-viewer view: Ana sees the sections, the realtime frame and everyone else see nothing of them", async () => {
    const card = await cardAs(s.sam, cardMessageId);
    expect(card?.profile).toMatchObject({
      state: "pending",
      sections: SECTIONS,
      agentName: "Nova",
      tainted: false,
      baseVersion: null,
    });
    expect(typeof card?.profile.expiresAt).toBe("string");
    expect(card?.profile.decided).toBeUndefined();

    const frames = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'message.created' and payload->'message'->>'id' = $2",
      [`conv:${novaDm}`, cardMessageId],
    );
    expect(frames.length).toBeGreaterThan(0);
    for (const f of frames) {
      expect(f.payload.message.card).toBeDefined();
      expect("profile" in f.payload.message.card).toBe(false);
      for (const v of Object.values(SECTIONS)) expect(JSON.stringify(f.payload)).not.toContain(v);
    }

    // Nobody else reads the DM, and the provider itself refuses anyone but Ana.
    expect((await s.alex.request("GET", `/api/v1/conversations/${novaDm}/messages`)).status).toBe(404);
    const provider = core().chatAgent.cardViews().get("profile");
    expect(provider).toBeDefined();
    for (const viewer of [s.alexId, s.victorId]) {
      const views = await core().db.withTenant({ organizationId: s.orgA, userId: viewer }, (tx) =>
        provider!.viewsOf(tx, [cardMessageId], viewer),
      );
      expect(views.size).toBe(0);
    }
  });

  it("never auto-approved: still pending after the propose transaction and a drain of every queue", async () => {
    expect((await requestOf(approvalId)).status).toBe("pending");
    await drainAll();
    expect((await requestOf(approvalId)).status).toBe("pending");
    expect(
      await q("select id from app.memory_files where scope_id = $1 and path = 'PROFILE.md'", [scopeId]),
    ).toEqual([]);
  });

  it("a turn of another bot is refused with profile_not_allowed", async () => {
    const scoutTurn = await s.turnOf(s.sam, s.samDm);
    const res = await propose({ eventId: scoutTurn.eventId, sections: SECTIONS });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      ok: false,
      code: "profile_not_allowed",
      sentence: PROFILE_SENTENCES.profile_not_allowed,
    });
    expect(await q("select id from app.approval_requests where kind = 'memory.profile'")).toHaveLength(1);
  });
});

describe("Ana saves it (D-47, D-54)", () => {
  it("Mia's, the admin's and Leo's saves → 404 and the request stays pending", async () => {
    for (const who of [s.alex, s.victor, s.eve]) {
      const res = await save(who, approvalId, { baseVersion: null });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("Ana");
    }
    expect((await requestOf(approvalId)).status).toBe("pending");
    expect(
      await q(
        "select id from app.audit_events where action = 'memory.profile_saved' and organization_id = $1",
        [s.orgA],
      ),
    ).toEqual([]);
  });

  it("Save writes PROFILE.md at the root of Nova's personal scope for Ana as Ana", async () => {
    const res = await save(s.sam, approvalId, { baseVersion: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ scopeId, path: "PROFILE.md", version: 1 });

    const [file] = await q(
      "select * from app.memory_files where scope_id = $1 and path = 'PROFILE.md' and deleted_at is null",
      [scopeId],
    );
    expect(file!.content).toBe(renderProfileMarkdown(SECTIONS));
    fileId = file!.id;
    const [scope] = await q("select kind, agent_id, owner_user_id from app.memory_scopes where id = $1", [
      scopeId,
    ]);
    expect(scope).toEqual({ kind: "personal", agent_id: novaId, owner_user_id: anaId() });
    const [rev] = await q(
      "select author_kind, author_id, approval_request_id from app.memory_file_revisions where file_id = $1 and version = 1",
      [fileId],
    );
    expect(rev).toEqual({ author_kind: "user", author_id: anaId(), approval_request_id: null });

    const req = await requestOf(approvalId);
    expect(req).toMatchObject({ status: "applied", decided_by: anaId() });

    const card = await cardAs(s.sam, cardMessageId);
    expect(card?.profile).toMatchObject({ state: "saved", decided: { by: "Sam Lee", edited: false } });

    const saved = await q(
      "select actor_kind, actor_id, resource_type, resource_id, metadata from app.audit_events where action = 'memory.profile_saved'",
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ actor_kind: "user", actor_id: anaId(), resource_type: "memory_file" });
    expect(saved[0]!.metadata).toEqual({ agentId: novaId, scopeId, version: 1, edited: false });
    const done = await q("select metadata from app.audit_events where action = 'onboarding.completed'");
    expect(done.map((d) => d.metadata)).toEqual([{ agentId: novaId }]);

    const [row] = await q("select status, completed_at from app.agent_onboarding where id = $1", [rowId]);
    expect(row!.status).toBe("done");
    expect(row!.completed_at).not.toBeNull();
    const updates = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'onboarding.updated' order by seq",
      [`user:${anaId()}`],
    );
    expect(updates.at(-1)?.payload).toEqual({ agentId: novaId });
    expect(updates.length).toBeGreaterThanOrEqual(2);
  });

  it("the same request twice → 409 already_decided", async () => {
    const res = await save(s.sam, approvalId, { baseVersion: null });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("already_decided");
  });

  it("base version mismatch → 409 memory_version_conflict with the current text; nothing saved", async () => {
    const edited = "## Who you are\nAna, now in Nordics too.\n";
    expect(
      (
        await ok(
          s.sam.request("PUT", `/api/v1/memory/files/${fileId}`, {
            content: edited,
            expectedVersion: 1,
          }) as Promise<Res>,
        )
      ).version,
    ).toBe(2);

    const turn = await s.turnOf(s.sam, novaDm, novaId);
    const res = await propose({ eventId: turn.eventId, sections: { goals: "Close Q1 renewals." } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    const second = res.body!.approvalId as string;
    const [p] = await q(
      "select p.op, p.base_version from app.memory_proposals p join app.approval_requests r on r.resource_id = p.id where r.id = $1",
      [second],
    );
    expect(p).toEqual({ op: "replace", base_version: 2 });

    const conflict = await save(s.sam, second, { baseVersion: 1 });
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(409);
    expect(conflict.body?.error?.code).toBe("memory_version_conflict");
    expect(conflict.body?.error?.details).toEqual({ currentVersion: 2, current: edited });
    expect((await requestOf(second)).status).toBe("pending");
    expect(await q("select id from app.audit_events where action = 'memory.profile_saved'")).toHaveLength(1);

    // "Not now": Ana dismisses it from the card; nothing is written.
    const r = await requestOf(second);
    const denied = await s.sam.request("POST", `/api/v1/cards/${r.card_message_id}/decision`, {
      outcome: "denied",
      actionHash: r.action_hash,
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect((await requestOf(second)).status).toBe("denied");
    const card = await cardAs(s.sam, r.card_message_id);
    expect(card?.profile?.state).toBe("not_saved");
    const [f] = await q("select version, content from app.memory_files where id = $1", [fileId]);
    expect(f).toEqual({ version: 2, content: edited });
  });
});
