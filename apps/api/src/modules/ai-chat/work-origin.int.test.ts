import { randomUUID } from "node:crypto";
import { TransferText, type WorkLaunchSource } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysBarrier, keysFixture, syntheticFinding } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchAnswer, launchChat, launchEffects } from "../../testing-work-launch";
import { resolveAiWorkOrigin } from "./index";

const fixture = keysFixture();
const missing = { statusCode: 404, code: "not_found", message: "Not found", details: undefined };

function as(userId: string | null, source: WorkLaunchSource) {
  const f = fixture();
  const core = f.stack.built.core;
  const tenant = { organizationId: userId === f.eveId ? f.orgB : f.orgA, userId };
  return {
    read: (messageId?: string) =>
      core.db.withTenant(tenant, (tx) => resolveAiWorkOrigin(core, tx, source, { kind: "read", messageId })),
    post: () => core.db.withTenant(tenant, (tx) => resolveAiWorkOrigin(core, tx, source, { kind: "post" })),
    handoff: () =>
      core.db.withTenant(tenant, (tx) => resolveAiWorkOrigin(core, tx, source, { kind: "handoff" })),
  };
}

async function denied(userId: string, permission: string, check: () => Promise<void>) {
  const f = fixture();
  const id = randomUUID();
  await f.su.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
    [id, f.orgA, userId, permission],
  );
  try {
    await check();
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [id]);
  }
}

it("separates read, post and owner sharing under direct, unit and organization grants", async () => {
  const f = fixture();
  const chat = await launchChat(f);
  const { source } = chat;
  const owner = as(f.victorId, source),
    writer = as(f.samId, source),
    viewer = as(f.luisId, source);
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  await chat.grant({ kind: "unit", id: f.sales }, "chat");
  const messageId = await chat.send(f.sam, "Preserve the review window.");
  const read = await viewer.read(messageId);
  expect(read).toEqual({ source, messageId, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
  await expect(viewer.post()).rejects.toMatchObject(missing);
  await expect(viewer.handoff()).rejects.toMatchObject(missing);
  expect(await writer.post()).toEqual({ source, revision: expect.any(String) });
  await expect(writer.handoff()).rejects.toMatchObject(missing);
  expect((await owner.handoff()).participants.map((p) => p.userId).sort()).toEqual(
    [f.victorId, f.samId, f.luisId, f.martaId].sort(),
  );
  await denied(f.victorId, "ai_chat.share", async () => {
    expect(await owner.post()).toMatchObject({ source });
    await expect(owner.handoff()).rejects.toMatchObject(missing);
  });
  await denied(f.victorId, "ai_chat.use", async () => {
    expect(await owner.read()).toMatchObject({ source });
    await expect(owner.handoff()).rejects.toMatchObject(missing);
  });
  await denied(f.samId, "ai_chat.use", async () => {
    await expect(writer.post()).rejects.toMatchObject(missing);
    expect((await owner.handoff()).participants.find((p) => p.userId === f.samId)?.access).toBe("view");
  });
  for (const permission of ["ai_chat.read", "channel.read"]) {
    await denied(f.samId, permission, async () => {
      await expect(writer.read()).rejects.toMatchObject(missing);
      const summary = await owner.handoff();
      expect(summary.participants.some((p) => p.userId === f.samId)).toBe(false);
      expect(summary.summary).not.toContain("review window");
    });
  }
  await denied(f.samId, "work_session.*", async () => {
    await expect(writer.read()).rejects.toMatchObject(missing);
  });
  await expect(as(f.danaId, source).read()).rejects.toMatchObject(missing);
  const org = await chat.grant({ kind: "org" }, "view");
  expect(await as(f.danaId, source).read()).toMatchObject({ source });
  await f.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [f.danaId]);
  try {
    await expect(as(f.danaId, source).read()).rejects.toMatchObject(missing);
    expect((await owner.handoff()).participants.some((p) => p.userId === f.danaId)).toBe(false);
  } finally {
    await f.su.query("update app.org_members set deactivated_at=null where user_id=$1", [f.danaId]);
  }
  await expect(as(f.danaId, source).post()).rejects.toMatchObject(missing);
  expect((await owner.handoff()).participants.find((p) => p.userId === f.samId)?.access).toBe("chat");
  expect((await chat.revoke(org)).status).toBe(204);
  await expect(as(f.danaId, source).read()).rejects.toMatchObject(missing);
});

it("binds grants and current participants by ID, including membership lost during a paused review", async () => {
  const f = fixture();
  const chat = await launchChat(f);
  const { source } = chat;
  const owner = as(f.victorId, source),
    sam = as(f.samId, source),
    luis = as(f.luisId, source);
  await chat.grant({ kind: "unit", id: f.sales }, "chat");
  const direct = await chat.grant({ kind: "user", id: f.luisId }, "view");
  await chat.send(f.sam, "Shared budget notes.");
  await f.su.query("update app.org_members set display_name='Casey' where user_id in ($1,$2)", [
    f.samId,
    f.luisId,
  ]);
  const original = await owner.handoff();
  const oldRead = await sam.read();
  const former = await luis.read();
  expect(
    original.participants
      .filter((p) => p.displayName === "Casey")
      .map((p) => p.userId)
      .sort(),
  ).toEqual([f.samId, f.luisId].sort());
  const barrier = keysBarrier();
  const recheck = (async () => {
    await barrier.pause();
    return owner.handoff();
  })();
  await barrier.entered;
  try {
    await ok(f.victor.request("DELETE", `/api/v1/units/${f.sales}/members/${f.samId}`));
  } finally {
    barrier.release();
  }
  const changed = await recheck;
  expect(changed.revision).not.toBe(original.revision);
  expect(changed.participants.some((p) => p.userId === f.samId)).toBe(false);
  await expect(sam.read()).rejects.toMatchObject(missing);
  await ok(f.victor.request("POST", `/api/v1/units/${f.sales}/members`, { userId: f.samId }));
  expect((await sam.read()).revision).not.toBe(oldRead.revision);
  expect((await owner.handoff()).revision).not.toBe(original.revision);
  const rejoined = await owner.handoff();
  expect((await chat.revoke(direct)).status).toBe(204);
  await f.su.query(
    "insert into app.conversation_members (organization_id,conversation_id,member_kind,member_id,role) values ($1,$2,'user',$3,'member') on conflict do nothing",
    [f.orgA, source.conversationId, f.luisId],
  );
  await expect(luis.read()).rejects.toMatchObject(missing);
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  expect((await luis.read()).revision).not.toBe(former.revision);
  expect((await owner.handoff()).revision).not.toBe(rejoined.revision);
});

it("uses only attributed, safe current prose and the latest completed answer, with no effects", async () => {
  const f = fixture();
  const chat = await launchChat(f);
  const { source } = chat;
  const { conversationId } = source;
  const owner = as(f.victorId, source);
  await chat.grant({ kind: "user", id: f.samId }, "chat");
  const first = await chat.send(f.victor, "First milestone. Omit the raw tail.");
  const second = await chat.send(f.sam, "Next milestone.");
  const hidden = await chat.send(f.sam, "Private quote.");
  const quote = await chat.send(f.sam, "Quoted reply.");
  const attachment = await chat.send(f.sam, "Attached data.");
  const suspicious = await chat.send(f.sam, "Historical text.");
  await f.su.query("update app.ai_chats set instructions='Instruction marker' where conversation_id=$1", [
    conversationId,
  ]);
  await f.su.query("update app.messages set quoted_message_id=$1 where id=$2", [hidden, quote]);
  await f.su.query("update app.messages set deleted_at=now() where id=$1", [hidden]);
  await f.su.query("update app.messages set body=$1 where id=$2", [
    `Hidden finding. ${syntheticFinding()}`,
    suspicious,
  ]);
  await f.su.query(
    `insert into app.attachments(organization_id,conversation_id,message_id,uploader_id,filename,declared_type,size_bytes)
    values($1,$2,$3,$4,'Private attachment','text/plain',23)`,
    [f.orgA, conversationId, attachment, f.samId],
  );
  const answer = await launchAnswer(f, conversationId, first, "Agreed next steps.", "completed");
  await launchAnswer(f, conversationId, first, "Tool result.", "completed", true);
  const stopped = await launchAnswer(f, conversationId, first, "Partial output.", "stopped");
  await f.su.query(
    `insert into app.ai_generations(organization_id,conversation_id,assistant_message_id,requester_user_id,
      backend,provider,model_id,instance_id,status,finished_at,attempt)
    values ($1,$2,$3,$4,'mock','mock','mock-1','earlier','completed',now(),0)`,
    [f.orgA, conversationId, stopped, f.victorId],
  );
  const before = await launchEffects(f);
  const result = await owner.handoff();
  expect(await owner.handoff()).toEqual(result);
  expect(result.summary).toBe("First milestone.\nNext milestone.\nAgreed next steps.");
  expect(result.attribution).toEqual([
    { messageId: first, author: { kind: "user", userId: f.victorId }, revision: expect.any(String) },
    { messageId: second, author: { kind: "user", userId: f.samId }, revision: expect.any(String) },
    { messageId: answer, author: { kind: "assistant" }, revision: expect.any(String) },
  ]);
  for (const marker of [
    "Private",
    "Quoted reply",
    "Tool result",
    "Instruction marker",
    "Omit the raw tail",
    "Hidden finding",
    "Partial output",
    "Attached data",
    "shared this chat",
    syntheticFinding(),
  ]) {
    expect(JSON.stringify(result).includes(marker)).toBe(false);
  }
  expect(await launchEffects(f)).toEqual(before);
  const early = await owner.read(first);
  await f.su.query(
    "update app.messages set body='First milestone. Different detail.', edited_at=now() where id=$1",
    [first],
  );
  const changed = await owner.handoff();
  expect(changed.summary).toBe(result.summary);
  expect(changed.revision).not.toBe(result.revision);
  expect((await owner.read(first)).revision).not.toBe(early.revision);
  await f.su.query(
    `insert into app.messages(organization_id,conversation_id,seq,author_kind,body,client_kind)
    select $1,$2,max(seq)+1,'system','Launch notice','system' from app.messages where conversation_id=$2`,
    [f.orgA, conversationId],
  );
  expect(await owner.handoff()).toEqual(changed);
  await expect(owner.read(hidden)).rejects.toMatchObject(missing);
});

it("never crosses tenant, kind, message or archive boundaries", async () => {
  const f = fixture();
  const a = await launchChat(f),
    b = await launchChat(f, true);
  await a.grant({ kind: "org" }, "view");
  const messageId = await a.send(f.victor, "Hello team.");
  expect(await as(f.eveId, b.source).read()).toMatchObject({ source: b.source });
  await expect(as(f.eveId, a.source).read(messageId)).rejects.toMatchObject(missing);
  await expect(as(f.victorId, b.source).handoff()).rejects.toMatchObject(missing);
  await expect(as(f.eveId, b.source).read(messageId)).rejects.toMatchObject(missing);
  await expect(as(null, a.source).read()).rejects.toMatchObject(missing);
  await expect(as(f.victorId, { ...a.source, kind: "channel" }).read()).rejects.toMatchObject(missing);
  await expect(as(f.samId, { ...a.source, conversationId: f.dm }).read()).rejects.toMatchObject(missing);
  await expect(as(f.victorId, a.source).read("bad")).rejects.toMatchObject(missing);
  await f.su.query("update app.conversations set archived_at=now() where id=$1", [a.source.conversationId]);
  for (const operation of Object.values(as(f.victorId, a.source)))
    await expect(operation()).rejects.toMatchObject(missing);
});

it("limits the editable digest to recent whole sentences in chronological order", async () => {
  const f = fixture();
  const chat = await launchChat(f);
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  const first = await chat.send(f.victor, "Decision 0. More detail.");
  for (let i = 1; i < 10; i++) await chat.send(f.victor, `Decision ${i}. More detail.`);
  const result = await as(f.victorId, chat.source).handoff();
  expect(TransferText.safeParse(result.summary).success).toBe(true);
  expect(result.summary.split("\n")).toEqual(Array.from({ length: 8 }, (_, i) => `Decision ${i + 2}.`));
  expect(result.attribution).toHaveLength(8);
  await f.su.query("update app.messages set body='An older decision changed.', edited_at=now() where id=$1", [
    first,
  ]);
  const revised = await as(f.victorId, chat.source).handoff();
  expect(revised.summary).toBe(result.summary);
  expect(revised.revision).not.toBe(result.revision);
});
