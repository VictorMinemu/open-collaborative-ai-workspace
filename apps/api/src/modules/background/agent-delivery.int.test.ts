import { randomUUID } from "node:crypto";
import { CoordinationCase, CoordinationInbox } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const fixture = useBackground();
const route = "/api/v1/coordination/from-agent";

async function propose(kind: "notice" | "request" = "notice", fresh = false) {
  const { s, personal, dm } = fixture.get();
  const notice = kind === "notice";
  const body = notice
    ? "Avisa a Alex de que el tren llega a las diez"
    : "Pídele a Alex que revise la entrega";
  const chat = fresh
    ? await ok(
        s.sam.request("POST", `/api/v1/agents/${personal}/chats`, {
          body,
          clientMessageId: randomUUID(),
        }) as Promise<Res>,
      )
    : null;
  const conversationId = (chat?.chat.id ?? dm) as string;
  const ev = chat
    ? (
        await s.su.query(
          "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2",
          [`cell:${s.orgA}`, chat.message.id],
        )
      ).rows[0].payload
    : await s.turnOf(s.sam, dm, personal, { body });
  const subject = notice ? "Hola, Alex. El tren llega a las diez." : "Alex, ¿podrías revisar la entrega?";
  const reply = await ok(
    s.cell("/messages", {
      agentId: personal,
      conversationId,
      threadRootMessageId: ev.thread.rootMessageId,
      text: `¿Lo envío?\n${notice ? "Aviso" : "Petición"} para Alex: ${subject}`,
      eventId: ev.eventId,
      inReplyToMessageId: ev.message.id,
      idempotencyKey: randomUUID(),
    }),
  );
  await ok(s.cell(`/turns/${ev.eventId}/done`, { agentId: personal, outcome: "replied" }));
  const input = {
    agentId: personal,
    conversationId,
    messageId: reply.messageId as string,
    recipientId: s.alexId,
    subject,
    kind,
  };
  const send = (patch: Record<string, unknown> = {}) =>
    s.sam.request("POST", route, { ...input, ...patch }) as Promise<Res>;
  const count = async () =>
    (await s.su.query("select id from app.coordination_cases where request_id = $1", [input.messageId]))
      .rowCount;
  return { s, input, send, count, eventId: ev.eventId as string };
}

it("delivers only the owner's approved agent text once and attributes the audit without leaking the draft", async () => {
  const { s, input, send, count } = await propose("notice", true);
  expect(await count()).toBe(0);
  for (const actor of [s.victor, s.alex, s.eve])
    expect((await actor.request("POST", route, input)).status).toBe(404);
  for (const patch of [
    { subject: "A different message" },
    { kind: "request" },
    { recipientId: s.victorId },
    { messageId: randomUUID() },
  ])
    expect((await send(patch)).status).toBe(409);
  expect(await count()).toBe(0);
  const [a, b] = await Promise.all([ok(send(), 201), ok(send(), 201)]);
  expect(a).toEqual(b);
  const receipt = CoordinationCase.parse(a);
  expect(receipt).toMatchObject({
    kind: "notice",
    state: "delivered",
    subject: input.subject,
    senderId: s.samId,
    recipientId: s.alexId,
  });
  expect(await count()).toBe(1);
  const inbox = CoordinationInbox.parse((await s.alex.request("GET", "/api/v1/coordination")).body);
  expect(inbox.cases).toContainEqual(receipt);
  expect(JSON.stringify(inbox)).not.toContain(input.messageId);
  const owner = CoordinationInbox.parse((await s.sam.request("GET", "/api/v1/coordination")).body);
  expect(owner.cases).toContainEqual({ ...receipt, senderRequestId: input.messageId });
  expect(JSON.stringify(inbox)).not.toContain("¿Lo envío?");
  const audit = await s.su.query(
    "select user_id,agent_id,metadata from app.audit_events where resource_id = $1 and action='coordination.notice'",
    [receipt.id],
  );
  expect(audit.rows).toHaveLength(1);
  expect(audit.rows[0]).toMatchObject({ user_id: s.samId, agent_id: input.agentId });
  expect(JSON.stringify(audit.rows)).not.toContain(input.subject);
});

it("rechecks the latest turn and never accepts on behalf of the recipient", async () => {
  const first = await propose("request");
  const second = await propose("request");
  expect((await first.send()).status).toBe(409);
  expect(await first.count()).toBe(0);
  expect(await ok(second.send(), 201)).toMatchObject({ kind: "request", state: "requested" });
});

it("rejects a tainted turn and a newly ambiguous directory without publishing", async () => {
  const { s, send, count, eventId } = await propose();
  await s.su.query("update app.org_members set display_name='Alex Cruz' where user_id=$1", [s.victorId]);
  try {
    expect((await send()).status).toBe(409);
  } finally {
    await s.su.query("update app.org_members set display_name='Víctor Ruiz' where user_id=$1", [s.victorId]);
  }
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [eventId]);
  expect((await send()).status).toBe(409);
  expect(await count()).toBe(0);
});

it("rejects unfinished, quoted or edited drafts and rechecks posting permissions after generation", async () => {
  const { s, input, send, count, eventId } = await propose("notice", true);
  await s.su.query("update app.agent_turns set done_at=null where event_id=$1", [eventId]);
  expect((await send()).status).toBe(409);
  await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [eventId]);
  const deny = randomUUID();
  await s.su.query(
    "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'channel.post','deny')",
    [deny, s.orgA, s.samId],
  );
  try {
    expect((await send()).status).toBe(403);
  } finally {
    await s.su.query("delete from app.permission_rules where id=$1", [deny]);
  }
  await s.su.query(
    "update app.messages set quoted_message_id=(select message_id from app.agent_turns where event_id=$2) where id=$1",
    [input.messageId, eventId],
  );
  expect((await send()).status).toBe(409);
  await s.su.query("update app.messages set quoted_message_id=null,edited_at=now() where id=$1", [
    input.messageId,
  ]);
  expect((await send()).status).toBe(409);
  expect(await count()).toBe(0);
});

it("blocks revoked agent authority and an attachment on the source message", async () => {
  const { s, send, count, input, eventId } = await propose("request", true);
  const deny = randomUUID();
  await s.su.query(
    "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'agent',$3,'channel.post','deny')",
    [deny, s.orgA, input.agentId],
  );
  try {
    expect((await send()).status).toBe(404);
  } finally {
    await s.su.query("delete from app.permission_rules where id=$1", [deny]);
  }
  await s.su.query(
    `insert into app.attachments (organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes,status)
      select organization_id,conversation_id,message_id,user_id,'private.pdf','application/pdf',10,'ready' from app.agent_turns where event_id=$1`,
    [eventId],
  );
  expect((await send()).status).toBe(409);
  expect(await count()).toBe(0);
});

it("sends exactly the owner's inline edit and preserves the private original, authorship and retry key", async () => {
  const { s, input, send, count } = await propose("request", true);
  const editedSubject = "¡Hola!\n¿Puedes revisar el informe del jueves?";
  for (const actor of [s.eve, s.alex])
    expect((await actor.request("POST", route, { ...input, editedSubject })).status).toBe(404);
  for (const patch of [
    { subject: "changed" },
    { kind: "notice" },
    { recipientId: s.victorId },
    { messageId: randomUUID() },
  ])
    expect((await send({ ...patch, editedSubject })).status).toBe(409);
  for (const invalid of ["  ", "\u202eabc", "x".repeat(801), `sk-${"a".repeat(36)}`])
    expect((await send({ editedSubject: invalid })).status).toBe(400);
  expect(await count()).toBe(0);
  const receipt = await ok(send({ editedSubject }), 201);
  expect(receipt).toMatchObject({
    senderId: s.samId,
    recipientId: s.alexId,
    subject: editedSubject,
    state: "requested",
    kind: "request",
  });
  expect(await ok(send({ editedSubject }), 201)).toEqual(receipt);
  expect((await send()).status).toBe(409);
  expect((await send({ editedSubject: "Different" })).status).toBe(409);
  expect(await count()).toBe(1);
  const inbox = CoordinationInbox.parse((await s.alex.request("GET", "/api/v1/coordination")).body);
  expect(inbox.cases.find((c) => c.id === receipt.id)).toEqual(receipt);
  expect(JSON.stringify(receipt)).not.toContain(input.subject);
  expect(JSON.stringify(receipt)).not.toContain(input.messageId);
  const audit = await s.su.query(
    "select user_id,agent_id,metadata from app.audit_events where resource_id=$1 and action='coordination.request'",
    [receipt.id],
  );
  expect(audit.rows).toHaveLength(1);
  expect(audit.rows[0]).toMatchObject({ user_id: s.samId, agent_id: input.agentId });
  expect(JSON.stringify(audit.rows)).not.toContain("jueves");
  const original = await s.su.query("select body from app.messages where id=$1", [input.messageId]);
  expect(original.rows[0].body).toContain(input.subject);
});

it("inline edits cannot replace a superseded proposal", async () => {
  const first = await propose();
  await propose();
  expect((await first.send({ editedSubject: "Updated" })).status).toBe(409);
  expect(await first.count()).toBe(0);
});
