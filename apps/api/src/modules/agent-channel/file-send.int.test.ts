import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage, type TestStorage } from "../../testing-storage";

/**
 * 07.25-16 (AGS3-02, AGS3-08; D-06, D-46; T-0725-16-*): `POST /agent-channel/v1/files/send` (`ocw_file_send`). A bot
 * writes one small text file straight into its reply: decided like every cell tool (the delivered turn, the tool on the
 * turn, the claim, the audit), stored through `storeServerAttachment` as a pending attachment of the turn and linked to
 * the reply the bot posts for it (like `ocw_sandbox_share`), capped per turn, per day and per message. Real PostgreSQL +
 * Redis + Garage.
 *
 * Cast (organization A): Sam Lee owns the personal agent Nova; Scout is the organization's team bot (Sam's DM with it);
 * Alex Kim is another member, not in Sam's DM with Nova. Organization B (Eve) has its own cell token.
 */

let storage: TestStorage;
let s: SandboxStack;
let novaId: string;
let novaDm: string;

const TOOL = BUILTIN_TOOLS.fileSend;
const REPORT = "# Q3\nAll good.";
const REPORT_BYTES = Buffer.byteLength(REPORT, "utf8");

/** `who` writes in `conversationId`; `agentId`'s one delivered turn for that message. */
async function turnIn(who: TestClient, conversationId: string, agentId: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `send me the report ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
      [`cell:${s.orgA}`, msg.id, agentId],
    )
  ).rows;
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0].payload as Json;
}

/** Puts `ocw_file_send` on a stored turn that does not carry it yet (no-op once the turn was offered it). */
const withTool = async (ev: Json): Promise<Json> => {
  await s.su.query(
    "update app.agent_turns set tools = array_append(tools, $2) where event_id = $1 and not ($2 = any(tools))",
    [ev.eventId, TOOL],
  );
  return ev;
};

/** The cell's `ocw_file_send` call for the delivered event `ev` (organization A's token by default). */
const send = (ev: Json, extra: Json = {}, token?: string) =>
  s.cell(
    "/files/send",
    { eventId: ev.eventId, agentId: ev.agent.id, name: "report.md", content: REPORT, ...extra },
    ...(token ? [token] : []),
  );

const sendOk = async (ev: Json, extra: Json = {}): Promise<Json> => {
  const body = await ok(send(ev, extra));
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
};

/** The cell's reply to a delivered turn, like the real plugin. */
const replyTo = (ev: Json, text = "Here is the report.") =>
  ok(
    s.cell("/messages", {
      agentId: ev.agent.id,
      conversationId: ev.conversation.id,
      threadRootMessageId: null,
      inReplyToMessageId: ev.message.id,
      eventId: ev.eventId,
      text,
      idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
    }),
  );

const sentAudits = async (eventId: string) =>
  (
    await s.su.query(
      "select actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = 'agent.file_sent' and metadata->>'eventId' = $1",
      [eventId],
    )
  ).rows as Json[];

/** `who`'s GET of a download route without following the redirect. */
const download = (who: TestClient, path: string) =>
  fetch(`${s.stack.baseUrl}${path}`, {
    redirect: "manual",
    headers: { origin: WEB_ORIGIN, cookie: who.cookieHeader },
  });

beforeAll(async () => {
  storage = await startTestStorage();
  try {
    s = await startSandboxStack({ env: { ...storage.env } });
  } catch (err) {
    await storage.stop();
    throw err;
  }
  await s.su.query("update app.agents set status = 'ready' where id = $1", [s.scoutId]);
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("tracer: Nova sends Sam report.md as an attachment of its reply (D-06)", () => {
  let ev: Json;
  let attachmentId: string;
  let downloadUrl: string;

  it("a bot's ocw_file_send of report.md in a live turn becomes an attachment of the turn's reply, served with Content-Disposition attachment, audited agent.file_sent { attachmentId, size } with no name or content", async () => {
    ev = await withTool(await turnIn(s.sam, novaDm, novaId));
    const body = await sendOk(ev);
    expect(body).toEqual({
      ok: true,
      attachmentId: expect.any(String),
      name: "report.md",
      size: REPORT_BYTES,
    });
    attachmentId = body.attachmentId as string;

    // Pending until the reply links it: nobody reads it yet.
    const pending = await download(s.sam, `/api/v1/attachments/${attachmentId}/download`);
    expect(pending.status).toBe(404);

    const reply = await replyTo(ev);
    const messages = (
      await ok(s.sam.request("GET", `/api/v1/conversations/${novaDm}/messages`) as Promise<Res>)
    ).messages as Json[];
    const posted = messages.find((m) => m.id === reply.messageId);
    expect(posted?.attachments).toHaveLength(1);
    const att = (posted?.attachments as Json[] | undefined)?.[0];
    expect(att).toMatchObject({
      id: attachmentId,
      messageId: reply.messageId,
      filename: "report.md",
      size: REPORT_BYTES,
      status: "ready",
      isImage: false,
    });
    downloadUrl = att?.downloadUrl as string;

    const res = await download(s.sam, downloadUrl);
    expect(res.status).toBe(302);
    const file = await fetch(res.headers.get("location") as string);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(await file.text()).toBe(REPORT);

    const audits = await sentAudits(ev.eventId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: "agent",
      actor_id: novaId,
      agent_id: novaId,
      user_id: s.samId,
      resource_type: "attachment",
      resource_id: attachmentId,
      result: "success",
    });
    expect(audits[0]?.metadata).toMatchObject({ attachmentId, size: REPORT_BYTES, eventId: ev.eventId });
    expect(audits[0]?.metadata).not.toHaveProperty("name");
    expect(audits[0]?.metadata).not.toHaveProperty("content");
    const claims = (
      await s.su.query(
        "select decision, reason, target from app.agent_tool_calls where event_id = $1 and tool = $2",
        [ev.eventId, TOOL],
      )
    ).rows;
    expect(claims).toEqual([{ decision: "allowed", reason: null, target: null }]);
    // Ids only: never the name or the content in any audit row of the turn.
    const raw = JSON.stringify(
      (
        await s.su.query("select metadata from app.audit_events where metadata->>'eventId' = $1", [
          ev.eventId,
        ])
      ).rows,
    );
    expect(raw).not.toContain("report.md");
    expect(raw).not.toContain("All good");
  });

  it("Alex (not in the DM) gets 404 on that attachment's download", async () => {
    const res = await download(s.alex, downloadUrl);
    expect(res.status).toBe(404);
  });
});
