import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";

/**
 * 07.27-30 (D-32; UI-SPEC § 11.4): a typed `/compact` in an agent chat or a bot DM is the compaction request, never a
 * message. `POST /api/v1/conversations/:id/messages` with the body `/compact` (any case, surrounding spaces; no
 * attachment, file or thread) in a bot conversation answers 202 `{ compactionId }` exactly like
 * `POST /conversations/:id/compact`: one pending compaction, one ids-only `agent.conversation_compact.v1` on the cell, no
 * message, no delivered turn. It refuses the same people at the same times (404 hidden, 403 `compact_not_allowed`, 409
 * `compact_busy`) and posts nothing then. Anywhere else, or with anything more, `/compact` is ordinary text. Real
 * PostgreSQL, Redis, pg-boss and Garage.
 *
 * Cast (07.27-18's): Sam Lee owns the personal agent Nova and has an agent chat C with it; Scout is a team bot with a DM
 * with Sam (and in #eng); Alex Kim is another member; Víctor Ruiz is the admin; Eve is organization B's admin.
 */

let storage: TestStorage;
let s: SandboxStack;
let novaId: string;
/** Sam's agent chat with Nova. */
let chatId: string;
/** Public: Scout, Sam and Alex (Víctor created it). */
let engId: string;
/** Sam's DM with Alex (people only). */
let peopleDm: string;

const COMPACT_FRAME = "agent.conversation_compact.v1";

const postIn = (who: TestClient, conversationId: string, payload: Json) =>
  who.request("POST", `/api/v1/conversations/${conversationId}/messages`, payload) as Promise<Res>;

const count = async (sqlText: string, params: unknown[]) =>
  Number((await s.su.query(sqlText, params)).rows[0].n);

/** What a refused or accepted typed `/compact` must not have written, per conversation, plus the compaction world. */
const world = async (conversationId: string) => ({
  messages: await count("select count(*)::int as n from app.messages where conversation_id = $1", [
    conversationId,
  ]),
  created: await count(
    "select count(*)::int as n from app.stream_events where stream_id = $1 and type = 'message.created'",
    [`conv:${conversationId}`],
  ),
  mentions: await count(
    "select count(*)::int as n from app.stream_events where type = 'agent.mention.v1' and payload->'conversation'->>'id' = $1",
    [conversationId],
  ),
  compactions: await count(
    "select count(*)::int as n from app.conversation_compactions where organization_id = $1",
    [s.orgA],
  ),
  frames: await count("select count(*)::int as n from app.stream_events where type = $1", [COMPACT_FRAME]),
});

/** Marks every unfinished turn in `conversationId` done, so no turn runs there. */
const finishTurnsIn = (conversationId: string) =>
  s.su.query("update app.agent_turns set done_at = now() where conversation_id = $1 and done_at is null", [
    conversationId,
  ]);

/** Frees a conversation after an accepted compaction (the cell answers `failed`: nothing posted). */
const settle = async (compactionId: string) =>
  expect((await s.cell(`/compactions/${compactionId}/result`, { outcome: "failed" })).status).toBe(200);

const mentionsOf = async (messageId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgA}`, messageId],
    )
  ).rows as Json[];

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: { ...storage.env } });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const personal = await ok(
    s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>,
  );
  novaId = personal.agent.id as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  const opened = await ok(
    s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan the Q1 launch" }) as Promise<Res>,
  );
  chatId = opened.chat.id as string;
  await finishTurnsIn(chatId);

  engId = (await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng" }) as Promise<Res>))
    .id as string;
  await ok(
    s.victor.request("POST", `/api/v1/channels/${engId}/members`, {
      kind: "agent",
      id: s.scoutId,
    }) as Promise<Res>,
  );
  for (const c of [s.sam, s.alex])
    await ok(c.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
  peopleDm = (
    await ok(
      s.sam.request("POST", "/api/v1/dms", {
        participants: [{ kind: "user", id: s.alexId }],
      }) as Promise<Res>,
    )
  ).id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
  await storage?.stop();
});

describe("a typed /compact in a bot conversation (D-32)", () => {
  it("a typed /compact in Sam's agent chat is not posted and creates one compaction", async () => {
    await s.su.query("delete from app.agent_usage_daily");
    const before = await world(chatId);
    const res = await postIn(s.sam, chatId, { body: " /Compact " });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(Object.keys(res.body ?? {})).toEqual(["compactionId"]);
    const compactionId = res.body?.compactionId as string;
    const after = await world(chatId);
    // No message, no message.created, no delivered turn; one compaction and one cell frame.
    expect(after).toEqual({ ...before, compactions: before.compactions + 1, frames: before.frames + 1 });
    const { rows } = await s.su.query(
      "select conversation_id, agent_id, requested_by, status from app.conversation_compactions where id = $1",
      [compactionId],
    );
    expect(rows[0]).toEqual({
      conversation_id: chatId,
      agent_id: novaId,
      requested_by: s.samId,
      status: "pending",
    });
    const frames = (
      await s.su.query(
        "select stream_id, payload from app.stream_events where type = $1 and payload->>'compactionId' = $2",
        [COMPACT_FRAME, compactionId],
      )
    ).rows as Json[];
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      stream_id: `cell:${s.orgA}`,
      payload: { compactionId, conversationId: chatId, agentId: novaId },
    });
    // The same rule as the menu: a second request while this one is pending is busy, and still posts nothing.
    const again = await postIn(s.sam, chatId, { body: "/compact" });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(codeOf(again)).toBe("compact_busy");
    expect(await world(chatId)).toEqual(after);
    await settle(compactionId);

    // A bot DM with a team bot works the same way.
    const dm = await postIn(s.sam, s.samDm, { body: "/COMPACT" });
    expect(dm.status, JSON.stringify(dm.body)).toBe(202);
    await settle(dm.body?.compactionId as string);
  });

  it("a person who may not prompt the bot there is refused and nothing is posted", async () => {
    const before = await world(chatId);
    // Alex cannot read Sam's agent chat; Eve (organization B) does not find it.
    const alex = await postIn(s.alex, chatId, { body: "/compact" });
    expect(alex.status, JSON.stringify(alex.body)).toBe(404);
    const eve = await postIn(s.eve, chatId, { body: "/compact" });
    expect(eve.status, JSON.stringify(eve.body)).toBe(404);
    expect(await world(chatId)).toEqual(before);

    // Sam's DM with Scout once Scout is disabled: 403 compact_not_allowed, nothing posted.
    await s.su.query("update app.agents set status = 'disabled' where id = $1", [s.scoutId]);
    try {
      const dmBefore = await world(s.samDm);
      const res = await postIn(s.sam, s.samDm, { body: "/compact" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(codeOf(res)).toBe("compact_not_allowed");
      expect(await world(s.samDm)).toEqual(dmBefore);
    } finally {
      await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
    }
  });

  it("while the bot's turn runs it answers compact_busy", async () => {
    await s.su.query("delete from app.agent_usage_daily");
    const msg = await ok(postIn(s.sam, chatId, { body: `please look into it ${randomUUID().slice(0, 6)}` }));
    expect(await mentionsOf(msg.id as string)).toHaveLength(1);
    const before = await world(chatId);
    const res = await postIn(s.sam, chatId, { body: "/compact" });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(codeOf(res)).toBe("compact_busy");
    expect(await world(chatId)).toEqual(before);
    await finishTurnsIn(chatId);
  });
});

describe("elsewhere /compact is ordinary text (D-32)", () => {
  it("in a channel, a people DM, with more text or with an attachment it is a message", async () => {
    await s.su.query("delete from app.agent_usage_daily");
    const compactions = (await world(chatId)).compactions;

    const inEng = await postIn(s.sam, engId, { body: "/compact" });
    expect(inEng.status, JSON.stringify(inEng.body)).toBe(200);
    expect(inEng.body?.body).toBe("/compact");

    const inDm = await postIn(s.sam, peopleDm, { body: "/compact" });
    expect(inDm.status, JSON.stringify(inDm.body)).toBe(200);
    expect(inDm.body?.body).toBe("/compact");

    const more = await postIn(s.sam, chatId, { body: "/compact now" });
    expect(more.status, JSON.stringify(more.body)).toBe(200);
    expect(more.body?.body).toBe("/compact now");
    const delivered = await mentionsOf(more.body?.id as string);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.payload.agent.id).toBe(novaId);
    await finishTurnsIn(chatId);

    const fileId = await uploadAttachment(s.sam, chatId, {
      name: "notes.txt",
      type: "text/plain",
      bytes: new TextEncoder().encode("compact these notes"),
    });
    const withFile = await postIn(s.sam, chatId, { body: "/compact", attachmentIds: [fileId] });
    expect(withFile.status, JSON.stringify(withFile.body)).toBe(200);
    expect(withFile.body?.body).toBe("/compact");
    await finishTurnsIn(chatId);

    expect((await world(chatId)).compactions).toBe(compactions);
  });
});
