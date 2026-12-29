import {
  MEMORY_LIMITS,
  PROFILE_SENTENCES,
  type ProfileSectionsValue,
  renderProfileMarkdown,
} from "@ocw/contracts";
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
  it("Nova's turn calls /profile/propose with seven of the ten sections and agentName 'Nova' → one memory.profile request approvable only by Ana", async () => {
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

/**
 * 07.26-23 Task 1 (AGS4-01; D-06, D-07, D-47, D-61): Ana's edited save is re-checked (sections, 6 KiB, secrets), never
 * lands over a newer profile, and the card says where it stands. Every case starts from a fresh proposal made by a
 * Nova DM turn; the live `PROFILE.md` version is read from the database (07.26-10's cases above leave it at 2).
 */

/** A detector-blocked key, assembled so no scanner reads it as a real one. */
const SECRET = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");

const liveVersion = async (): Promise<number | null> =>
  (
    await q(
      "select version from app.memory_files where scope_id = $1 and lower(path) = 'profile.md' and deleted_at is null",
      [scopeId],
    )
  )[0]?.version ?? null;

/**
 * A fresh proposal from a new Nova DM turn. Earlier proposals are moved to yesterday and the turn budget is cleared
 * first, so this file never meets the daily cap (07.26-23 Task 2 tests the cap itself).
 */
async function freshProposal(
  sections: ProfileSectionsValue = SECTIONS,
  agentName?: string,
): Promise<{ id: string; messageId: string; content: string; baseVersion: number | null }> {
  await s.su.query(
    "update app.approval_requests set created_at = created_at - interval '1 day' where kind = 'memory.profile'",
  );
  await s.su.query("delete from app.agent_usage_daily");
  const turn = await s.turnOf(s.sam, novaDm, novaId);
  const res = await propose({ eventId: turn.eventId, sections, ...(agentName ? { agentName } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  const id = res.body!.approvalId as string;
  const [p] = await q(
    "select p.content, p.base_version from app.memory_proposals p join app.approval_requests r on r.resource_id = p.id where r.id = $1",
    [id],
  );
  return { id, messageId: res.body!.messageId, content: p!.content, baseVersion: p!.base_version };
}

/** The profile card's view of `approvalId` as the provider composes it for `viewer` (no DM read needed). */
async function viewOf(approvalId: string, viewer = anaId()): Promise<Json | null> {
  const r = await requestOf(approvalId);
  const provider = core().chatAgent.cardViews().get("profile");
  const views = await core().db.withTenant({ organizationId: s.orgA, userId: viewer }, (tx) =>
    provider!.viewsOf(tx, [r.card_message_id], viewer),
  );
  return (views.get(r.card_message_id) ?? null) as Json | null;
}

describe("Ana's edited save (07.26-23: D-06, D-07, D-47)", () => {
  it("save with {content, baseVersion} re-parses the ten sections, re-checks 6 KiB and secrets: her exact text, edited: true", async () => {
    const p = await freshProposal();
    const base = await liveVersion();
    expect(p.baseVersion).toBe(base);
    const mine = `A note of my own.\n\n${p.content.replace(SECTIONS.goals!, "Close Q4 renewals and open Portugal.")}`;
    const res = await save(s.sam, p.id, { content: mine, baseVersion: base });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ scopeId, path: "PROFILE.md", version: base! + 1 });
    const [f] = await q("select content from app.memory_files where id = $1", [fileId]);
    expect(f!.content).toBe(mine);

    const saved = await q(
      "select metadata from app.audit_events where action = 'memory.profile_saved' order by occurred_at desc limit 1",
    );
    expect(saved[0]!.metadata).toEqual({ agentId: novaId, scopeId, version: base! + 1, edited: true });
    const view = await viewOf(p.id);
    expect(view).toMatchObject({ state: "saved", decided: { by: "Sam Lee", edited: true } });
    expect(view?.refusal).toBeUndefined();
  });

  it("an edit holding a secret → 422 secret_detected with {section, lines, kinds}, never values; nothing written", async () => {
    const p = await freshProposal();
    const base = await liveVersion();
    const withKey = p.content.replace(SECTIONS.toolsYouUse!, `${SECTIONS.toolsYouUse}\napi_key = ${SECRET}`);
    const line = withKey.split("\n").findIndex((l) => l.includes(SECRET)) + 1;
    const res = await save(s.sam, p.id, { content: withKey, baseVersion: base });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body?.error?.code).toBe("secret_detected");
    expect(res.body?.error?.details).toEqual({ section: "toolsYouUse", lines: [line], kinds: ["secret"] });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("samples");
    expect(await liveVersion()).toBe(base);
    expect((await requestOf(p.id)).status).toBe("pending");
  });

  it("an edit over 6 KiB → 422 profile_too_large {bytes: 6145} with the 6 KB sentence; exactly 6,144 bytes saves", async () => {
    const limit = MEMORY_LIMITS.profileBytes;
    expect(limit).toBe(6_144);
    const p = await freshProposal();
    const base = await liveVersion();
    const head = "## Who you are\n";
    const over = head + "a".repeat(limit + 1 - head.length);
    const res = await save(s.sam, p.id, { content: over, baseVersion: base });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body?.error?.code).toBe("profile_too_large");
    expect(res.body?.error?.details).toEqual({ bytes: limit + 1 });
    expect(res.body?.error?.message).toBe(
      `Profiles can be up to ${limit / 1024} KB. Shorten it and save again.`,
    );
    expect(res.body?.error?.message).toBe("Profiles can be up to 6 KB. Shorten it and save again.");
    expect((await requestOf(p.id)).status).toBe("pending");

    const exact = head + "a".repeat(limit - head.length);
    const fits = await save(s.sam, p.id, { content: exact, baseVersion: base });
    expect(fits.status, JSON.stringify(fits.body)).toBe(200);
    expect(fits.body?.version).toBe(base! + 1);
  });

  it("a version mismatch → 409 memory_version_conflict with the current text and the card view becomes stale", async () => {
    const p = await freshProposal({ goals: "Close Q1 renewals." });
    const base = await liveVersion();
    expect(p.baseVersion).toBe(base);
    const hers = "## Who you are\nAna, written by hand.\n";
    const put = await ok(
      s.sam.request("PUT", `/api/v1/memory/files/${fileId}`, {
        content: hers,
        expectedVersion: base,
      }) as Promise<Res>,
    );
    expect(put.version).toBe(base! + 1);

    const first = await save(s.sam, p.id, { baseVersion: base });
    expect(first.status, JSON.stringify(first.body)).toBe(409);
    expect(first.body?.error?.code).toBe("memory_version_conflict");
    expect(first.body?.error?.details).toEqual({ currentVersion: base! + 1, current: hers });
    // A one-tap Save writes only over the base it was proposed on, even when it names the live version.
    const second = await save(s.sam, p.id, { baseVersion: base! + 1 });
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body?.error?.code).toBe("memory_version_conflict");
    expect(second.body?.error?.details).toEqual({ currentVersion: base! + 1, current: hers });
    expect((await requestOf(p.id)).status).toBe("pending");
    expect((await viewOf(p.id))?.state).toBe("stale");

    const merged = `${hers}\n${p.content}`;
    const res = await save(s.sam, p.id, { content: merged, baseVersion: base! + 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.version).toBe(base! + 2);
    expect((await viewOf(p.id))?.decided?.edited).toBe(true);
  });

  it("Not now through POST /cards/:messageId/decision denies the request and the view becomes not_saved", async () => {
    const p = await freshProposal();
    const r = await requestOf(p.id);
    const denied = await s.sam.request("POST", `/api/v1/cards/${p.messageId}/decision`, {
      outcome: "denied",
      actionHash: r.action_hash,
    });
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect((await viewOf(p.id))?.state).toBe("not_saved");
    const res = await save(s.sam, p.id, { baseVersion: await liveVersion() });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("already_decided");
  });

  it("after 14 days the view is expired and a save → 409 already_decided", async () => {
    const p = await freshProposal();
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 minute' where id = $1",
      [p.id],
    );
    expect((await viewOf(p.id))?.state).toBe("expired");
    const res = await save(s.sam, p.id, { baseVersion: p.baseVersion });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("already_decided");
  });

  it("the save body has no agentName: 400 and the agent is still Nova", async () => {
    const p = await freshProposal(SECTIONS, "Nora");
    const res = await save(s.sam, p.id, { baseVersion: p.baseVersion, agentName: "Nora" });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect((await q("select name from app.agents where id = $1", [novaId]))[0]!.name).toBe("Nova");
    expect((await requestOf(p.id)).status).toBe("pending");
  });

  it("the inbox lists memory.profile with decision 'open', never inline; Mia's and Sam's inboxes do not list it", async () => {
    const p = await freshProposal();
    const mine = await ok(s.sam.request("GET", "/api/v1/approvals-inbox") as Promise<Res>);
    const item = (mine.items as Json[]).find((i) => i.type === "approval" && i.approval.id === p.id);
    expect(item?.decision).toBe("open");
    expect(item?.approval.kind).toBe("memory.profile");
    for (const who of [s.alex, s.victor]) {
      const theirs = await ok(who.request("GET", "/api/v1/approvals-inbox") as Promise<Res>);
      expect((theirs.items as Json[]).some((i) => i.type === "approval" && i.approval.id === p.id)).toBe(
        false,
      );
    }
  });

  it("the generic approve path re-checks too: a proposal holding a secret ends failed secret_detected, nothing written", async () => {
    const p = await freshProposal({ ...SECTIONS, toolsYouUse: `Holded.\napi_key = ${SECRET}` });
    const base = await liveVersion();
    const r = await requestOf(p.id);
    const res = await s.sam.request("POST", `/api/v1/approvals/${p.id}/decision`, {
      outcome: "approved",
      actionHash: r.action_hash,
    });
    expect([200, 409, 422], JSON.stringify(res.body)).toContain(res.status);
    expect(await requestOf(p.id)).toMatchObject({ status: "failed", result_code: "secret_detected" });
    expect(await liveVersion()).toBe(base);
  });

  it("a deleted Nova makes the request gone: failed bot_deleted, the view expired, a save → 409 already_decided", async () => {
    const p = await freshProposal();
    const del = await s.sam.request("DELETE", `/api/v1/agents/${novaId}`);
    expect([200, 204], JSON.stringify(del.body)).toContain(del.status);
    expect(await requestOf(p.id)).toMatchObject({ status: "failed", result_code: "bot_deleted" });
    expect((await viewOf(p.id))?.state).toBe("expired");
    const res = await save(s.sam, p.id, { baseVersion: p.baseVersion });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error?.code).toBe("already_decided");
  });
});
