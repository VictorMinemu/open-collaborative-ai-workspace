import { randomUUID } from "node:crypto";
import { SkillDraftCardView } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.27-25 Task 2 (SKL-02; D-04, D-12, D-14, D-33, D-37, CD-3; UI-SPEC § 7, R11): update drafts and the six states of
 * the `skill_draft` card. An update carries its current version, the next one and the files it changes, and its Save
 * makes the next version of Ana's personal skill, stable at once. Discard, expiry and a skill that moved on close or
 * stop a draft without writing anything. `GET /api/v1/skill-drafts/:draftId` (the editor's Edit) answers the same view
 * to the asker only. Real PostgreSQL, Redis and pg-boss; drafts staged through the real cell route and decided through
 * the real card decision route.
 *
 * Cast (07.27-10's, on `startSandboxStack`): Ana = `s.sam` (standard member, owner of the personal agent Nova), Mia =
 * `s.alex` (standard member), Sam = `s.victor` (admin), Leo = `s.eve` (organization B).
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
/** Ana's personal skill `supplier-emails`, v1 saved through the real path. */
let skillId: string;

const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const DESCRIPTION = "How we write to suppliers: tone, structure and the follow-up rule.";
const BODY = "# Supplier emails\n\nBe brief. Name the order number.\n";
const SECRET = ["sk", "ant", "api03", "Pq3Wn8Zr5Tx1Mb7Kc4Lf9Hd2Jv6"].join("-");

async function novaTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await s.su.query(
    "update app.skill_drafts set created_at = now() - interval '25 hours' where owner_user_id = $1",
    [s.samId],
  );
  return s.turnOf(s.sam, chatId, novaId, { body: `a skill please ${randomUUID().slice(0, 6)}` });
}

/** Nova drafts for Ana through the real cell route (a fresh turn unless one is given). */
async function stage(
  extra: Json = {},
  ev?: Json,
): Promise<{ draftId: string; messageId: string; state: string }> {
  const turn = ev ?? (await novaTurn());
  const res = await s.cell("/skills/draft", {
    eventId: turn.eventId,
    name: "supplier-emails",
    description: DESCRIPTION,
    body: BODY,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  return res.body as { draftId: string; messageId: string; state: string };
}

/** An update of Ana's skill (its own name, a changelog). */
const stageUpdate = (extra: Json = {}, ev?: Json) =>
  stage({ skillId, changelog: "Adds the follow-up email", ...extra }, ev);

const cardAs = (who: typeof s.sam, messageId: string) =>
  who.request("GET", `/api/v1/cards/${messageId}`) as Promise<Res>;
const viewOf = async (messageId: string) => (await ok(cardAs(s.sam, messageId))).skillDraft as Json;
const draftAs = (who: typeof s.sam, draftId: string) =>
  who.request("GET", `/api/v1/skill-drafts/${draftId}`) as Promise<Res>;

async function decide(messageId: string, outcome: "approved" | "denied") {
  const actionHash = (await ok(cardAs(s.sam, messageId))).approval.actionHash as string;
  return s.sam.request("POST", `/api/v1/cards/${messageId}/decision`, {
    outcome,
    actionHash,
  }) as Promise<Res>;
}

const versionsOf = () =>
  q(
    "select id, seq, semver, changelog, origin, author_agent_id, outside_content from app.skill_versions where skill_id = $1 order by seq",
    [skillId],
  );
const skillRow = async () => (await q("select * from app.skills where id = $1", [skillId]))[0]!;
const requestOf = async (draftId: string) =>
  (
    await q("select * from app.approval_requests where kind = 'skill.save' and resource_id = $1", [draftId])
  )[0]!;
const draftRow = async (draftId: string) =>
  (await q("select * from app.skill_drafts where id = $1", [draftId]))[0]!;

/** One card of each state, for the "nobody else" checks at the end. */
const byState: Record<string, { draftId: string; messageId: string }> = {};

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "Let's keep our supplier rules",
      }) as Promise<Res>,
    )
  ).chat.id;
  // v1 through the real path: Nova drafts, Ana saves.
  const v1 = await stage();
  expect((await decide(v1.messageId, "approved")).status).toBe(200);
  skillId = (
    await q("select id from app.skills where owner_user_id = $1 and name = 'supplier-emails'", [s.samId])
  )[0]!.id as string;
  byState.saved = v1;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("update drafts and the card states (D-04, D-12, CD-3)", () => {
  it("an update draft carries current {seq, version}, the next semver and the files it changes, and Save creates seq n+1, stable at once", async () => {
    const staged = await stageUpdate({
      body: `${BODY}Always send a follow-up after three days.\n`,
      files: [{ path: "references/follow-up.md", text: "Hi, a short follow-up on order {n}.\n" }],
    });
    expect(staged.state).toBe("pending");
    const view = await viewOf(staged.messageId);
    expect(view).toMatchObject({
      mode: "update",
      state: "pending",
      current: { seq: 1, version: "1.0.0" },
      // D-04: an agent's update names no bump, so it takes the default one, the patch.
      next: "1.0.1",
      changedFiles: 2,
      changelog: "Adds the follow-up email",
      skillId,
      mayDecide: true,
    });
    expect((await draftRow(staged.draftId)).base_version_id).toBe((await versionsOf())[0]!.id);

    expect((await decide(staged.messageId, "approved")).status).toBe(200);
    const versions = await versionsOf();
    expect(versions.map((v) => [v.seq, v.semver, v.changelog, v.origin, v.author_agent_id])).toEqual([
      [1, "1.0.0", null, "agent", novaId],
      [2, "1.0.1", "Adds the follow-up email", "agent", novaId],
    ]);
    expect((await skillRow()).stable_version_id).toBe(versions[1]!.id);
    expect(
      await q("select subject, subject_id from app.skill_installs where skill_id = $1", [skillId]),
    ).toEqual([{ subject: "user", subject_id: s.samId }]);
    expect(await draftRow(staged.draftId)).toMatchObject({
      state: "saved",
      saved_version_id: versions[1]!.id,
    });
    expect(await viewOf(staged.messageId)).toMatchObject({ state: "saved", mayDecide: false, skillId });
  });

  it("Discard closes the card and the request; nothing is written", async () => {
    const staged = await stage({ name: "discard-me" });
    expect((await decide(staged.messageId, "denied")).status).toBe(200);
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "denied", decided_by: s.samId });
    expect(await draftRow(staged.draftId)).toMatchObject({ state: "discarded", saved_version_id: null });
    const view = await viewOf(staged.messageId);
    expect(view).toMatchObject({ state: "discarded", mayDecide: false, decided: { edited: false } });
    expect(view.decided.by).toBe("Sam Lee");
    expect(
      await q("select id from app.skills where owner_user_id = $1 and name = 'discard-me'", [s.samId]),
    ).toEqual([]);
    byState.discarded = staged;
  });

  it("a draft older than 14 days reads expired and cannot be saved", async () => {
    const staged = await stage({ name: "too-late" });
    await s.su.query("update app.skill_drafts set expires_at = now() - interval '1 minute' where id = $1", [
      staged.draftId,
    ]);
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 minute' where id = $1",
      [(await draftRow(staged.draftId)).approval_request_id],
    );
    expect(await viewOf(staged.messageId)).toMatchObject({ state: "expired", mayDecide: false });
    const res = await decide(staged.messageId, "approved");
    expect(res.status).toBe(409);
    expect((res.body?.error as Json)?.code).toBe("approval_expired");
    expect(
      await q("select id from app.skills where owner_user_id = $1 and name = 'too-late'", [s.samId]),
    ).toEqual([]);
    expect(await requestOf(staged.draftId)).toMatchObject({ status: "pending" });
    byState.expired = staged;
  });

  it("a draft whose skill moved on reads stale, and its Save fails skill_draft_stale without writing a version", async () => {
    const first = await stageUpdate({ body: `${BODY}First idea.\n`, changelog: "First idea" });
    const second = await stageUpdate({ body: `${BODY}Second idea.\n`, changelog: "Second idea" });
    expect((await viewOf(first.messageId)).state).toBe("pending");
    expect((await decide(second.messageId, "approved")).status).toBe(200);
    expect((await versionsOf()).map((v) => [v.seq, v.semver])).toEqual([
      [1, "1.0.0"],
      [2, "1.0.1"],
      [3, "1.0.2"],
    ]);

    const stale = await viewOf(first.messageId);
    expect(stale).toMatchObject({ state: "stale", mayDecide: false, current: { seq: 2, version: "1.0.1" } });
    const res = await decide(first.messageId, "approved");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await requestOf(first.draftId)).toMatchObject({
      status: "failed",
      result_code: "skill_draft_stale",
    });
    expect(await versionsOf()).toHaveLength(3);
    expect((await skillRow()).stable_version_id).toBe((await versionsOf())[2]!.id);
    expect(await viewOf(first.messageId)).toMatchObject({ state: "stale", mayDecide: false });
    byState.stale = first;
  });

  it("Save from a tainted turn shows the outside-content strip and flags the version and the skill", async () => {
    expect((await skillRow()).outside_content).toBe(false);
    const ev = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [ev.eventId]);
    const staged = await stageUpdate(
      { body: `${BODY}From the supplier's site.\n`, changelog: "Supplier site" },
      ev,
    );
    expect(await viewOf(staged.messageId)).toMatchObject({
      mode: "update",
      state: "pending",
      outsideContent: true,
    });
    expect((await decide(staged.messageId, "approved")).status).toBe(200);
    const latest = (await versionsOf()).at(-1)!;
    expect(latest).toMatchObject({ seq: 4, semver: "1.0.3", outside_content: true });
    expect(await skillRow()).toMatchObject({ outside_content: true, stable_version_id: latest.id });
  });

  it("a blocked draft cannot be decided from its card", async () => {
    const staged = await stage({ name: "has-secret", body: `key ${SECRET}\n` });
    expect(staged.state).toBe("blocked");
    expect(await viewOf(staged.messageId)).toMatchObject({
      state: "blocked",
      blocked: { code: "secret", path: "SKILL.md" },
      mayDecide: false,
    });
    byState.blocked = staged;
    byState.pending = await stage({ name: "still-pending" });
  });
});

describe("GET /skill-drafts/:draftId answers only the asker (D-06, D-37)", () => {
  it("Ana gets the card's own view; Mia, Sam (admin), a random id and Leo (organization B) get 404 skill_not_found", async () => {
    const { draftId, messageId } = byState.pending!;
    const res = await draftAs(s.sam, draftId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(SkillDraftCardView.safeParse(res.body).success).toBe(true);
    expect(res.body).toEqual(await viewOf(messageId));
    // UI-SPEC § 3 "From a draft": the form's strip names the agent and the chat the draft came from.
    const title = (await q("select title from app.agent_chats where conversation_id = $1", [chatId]))[0]!
      .title;
    expect(res.body?.source).toEqual({ agentName: "Nova", chatTitle: title });

    for (const [who, id] of [
      [s.alex, draftId],
      [s.victor, draftId],
      [s.sam, randomUUID()],
      [s.sam, "not-a-uuid"],
      [s.eve, draftId],
    ] as const) {
      const other = await draftAs(who, id);
      expect(other.status, JSON.stringify(other.body)).toBe(404);
      expect((other.body?.error as Json)?.code).toBe("skill_not_found");
    }
  });

  it("every state reads through the route for Ana, and Mia's and Sam's card views are null for every state", async () => {
    expect(Object.keys(byState).sort()).toEqual([
      "blocked",
      "discarded",
      "expired",
      "pending",
      "saved",
      "stale",
    ]);
    const provider = core().chatAgent.cardViews().get("skill_draft");
    for (const [state, { draftId, messageId }] of Object.entries(byState)) {
      expect((await ok(draftAs(s.sam, draftId))).state, state).toBe(state);
      for (const viewer of [s.alexId, s.victorId]) {
        const views = await core().db.withTenant({ organizationId: s.orgA, userId: viewer }, (tx) =>
          provider!.viewsOf(tx, [messageId], viewer),
        );
        expect(views.size, state).toBe(0);
      }
      expect((await draftAs(s.alex, draftId)).status).toBe(404);
      expect((await draftAs(s.victor, draftId)).status).toBe(404);
    }
  });
});
