import { randomUUID } from "node:crypto";
import {
  FolderCallClaim,
  type FolderOperationResult,
  type FolderWrite,
  type LocalFolderCall,
  MAX_TOOL_CALLS_PER_TURN,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type FolderStack, folderStack } from "../local-folders/testing";

let f: FolderStack;
const writeRevision = 2;
beforeAll(async () => {
  f = await folderStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
const path = "notes/readme.txt",
  text = "synthetic owner content";
const prefix = "/agent-channel/v1/local-folders";
async function cell(eventId: string, call?: LocalFolderCall, agentId = f.agentId) {
  const res = await fetch(f.stack.baseUrl + prefix + (call ? "" : "/approved"), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${f.cellToken}` },
    body: JSON.stringify({ eventId, agentId, ...(call ? { toolCallId: randomUUID(), call } : {}) }),
  });
  return {
    body: (await res.json()) as Record<string, unknown>,
    status: res.status,
    cache: res.headers.get("cache-control"),
  };
}
async function fresh() {
  const id = randomUUID();
  await f.turn(id);
  return id;
}
async function command(kind: "read" | "write" | "review") {
  const frame = await f.origin.next(
    (x) => x.kind === "folder.command" && (x.payload as { action?: string })?.action === kind,
  );
  const operationId = String(frame.id);
  f.origin.ack(operationId);
  const route = `operations/${operationId}`;
  const linkId = f.hub.folderConnection(f.deviceId)!.id;
  const claim = async () => {
    const res = await f.post(route + "/claim", { linkId });
    expect(res.status).toBe(200);
    const c = FolderCallClaim.parse(await res.json());
    const permit = { nonce: c.nonce, revision: c.revision, actionHash: c.actionHash };
    return {
      c,
      permit,
      send: (result: FolderOperationResult) => f.post(route + "/result", { linkId, permit, result }),
      commit: () => f.post(route + "/permit", { linkId, permit }),
    };
  };
  return { operationId, linkId, route, claim };
}
const stop = (eventId: string) => f.owner.request("POST", `/api/v1/agent-turns/${eventId}/stop`, {});
const read = () => ({ op: "read" as const, folderId: f.folderId, path });
const result = { kind: "read" as const, path, text, sha256: sha256Hex(text) };
it("discovers only the owner's live grant, counts the call and persists taint before disclosing names", async () => {
  const answer = await cell(f.eventId, { op: "list" });
  expect(answer.status).toBe(200);
  expect(answer.body).toEqual({
    kind: "roots",
    folders: [
      { folderId: f.folderId, alias: f.registration.alias, rights: f.registration.grants[0]?.rights },
    ],
  });
  expect(answer.cache).toBe("no-store");
  const turn = (
    await f.seed.query("select tainted,tool_calls from app.agent_turns where event_id=$1", [f.eventId])
  ).rows[0];
  expect(turn).toEqual({ tainted: true, tool_calls: 1 });
  expect((await cell(f.eventId, { ...read(), folderId: randomUUID() })).body).toEqual({
    kind: "refused",
    code: "denied",
  });
  expect((await cell(f.eventId, read(), randomUUID())).status).toBe(403);
  expect((await cell(f.eventId, write())).body).toEqual({ kind: "refused", code: "denied" });
});
it("delivers a safe directed read once and clears private bytes after checking the live audience", async () => {
  const eventId = await fresh();
  const waiting = cell(eventId, read());
  const c = await command("read");
  const { send } = await c.claim();
  expect((await send(result)).status).toBe(200);
  expect((await waiting).body).toEqual(result);
  const row = (
    await f.seed.query("select body,result from app.local_folder_operations where id=$1", [c.operationId])
  ).rows[0];
  expect(JSON.stringify(row)).not.toContain(text);
  const logs = await f.seed.query("select payload from app.stream_events");
  expect(JSON.stringify(logs.rows)).not.toContain(path);
  expect(JSON.stringify(logs.rows)).not.toContain(text);
});
it("does not inherit another named bot's folder rights when the owner changes its scope", async () => {
  const other = randomUUID(),
    dm = randomUUID(),
    event = randomUUID();
  const { seed, organizationId: org, ownerId: owner } = f;
  await seed.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values($1,$2,'Writer','writer','x','mock','test','ready')",
    [other, org],
  );
  await seed.query(
    "insert into app.conversations(id,organization_id,kind,visibility,created_by) values($1,$2,'dm','private',$3)",
    [dm, org, owner],
  );
  await seed.query(
    "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id) values($1,$2,'user',$3),($1,$2,'agent',$4)",
    [org, dm, owner, other],
  );
  await seed.query(
    "insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,tools) values($1,$2,$3,$4,$5,'dm',uuidv7(),array['ocw_local_folder'])",
    [event, org, other, owner, dm],
  );
  for (const scope of ["team", "personal"] as const) {
    if (scope === "personal")
      await seed.query("update app.agents set scope='personal',owner_user_id=$1 where id=$2", [owner, other]);
    expect((await cell(await fresh(), { op: "list" })).body).toMatchObject({
      folders: [{ folderId: f.folderId }],
    });
    const denied = [
      await cell(event, { op: "list" }, other),
      await cell(event, read(), other),
      await cell(event, write(), other),
    ];
    expect(denied[0]?.body).toMatchObject({ kind: "roots", folders: [] });
    for (const r of denied.slice(1)) expect(r.body).toMatchObject({ kind: "refused" });
    const text = JSON.stringify(denied);
    for (const value of [f.registration.alias, f.folderId, path, write().text])
      expect(text).not.toContain(value);
    expect(f.origin.pending("folder.command")).toHaveLength(0);
  }
});
it("rejects ambient and stopped turns and removed agents without enqueuing", async () => {
  for (const origin of ["automation", "import", "consult", "work_session"]) {
    const id = await fresh();
    await f.seed.query("update app.agent_turns set origin_kind=$1 where event_id=$2", [origin, id]);
    expect((await cell(id, read())).body).toMatchObject({ kind: "refused" });
  }
  const stopped = await fresh();
  expect((await stop(stopped)).status).toBe(200);
  expect((await cell(stopped, read())).status).toBe(409);
  expect((await cell(stopped)).status).toBe(409);
  const disabled = await fresh();
  await f.seed.query("update app.agents set status='disabled' where id=$1", [f.agentId]);
  try {
    expect((await cell(disabled, read())).body).toMatchObject({ kind: "refused" });
  } finally {
    await f.seed.query("update app.agents set status='ready' where id=$1", [f.agentId]);
  }
});
it("orders Stop against both queued and claimed operations and refuses late replies", async () => {
  for (const claimed of [false, true]) {
    const eventId = await fresh();
    const waiting = cell(eventId, read());
    const operation = await command("read");
    const pending = claimed ? await operation.claim() : null;
    expect((await stop(eventId)).status).toBe(200);
    const response = pending
      ? await pending.send(result)
      : await f.post(operation.route + "/claim", { linkId: operation.linkId });
    expect(response.status).toBe(404);
    expect((await waiting).body).toMatchObject({ kind: "refused" });
  }
});
it("checks all readers again after dispatch and after a delayed result", async () => {
  const eventId = await fresh();
  const waiting = cell(eventId, read());
  const c = await command("read");
  const { send } = await c.claim();
  const member = randomUUID();
  await f.seed.query(
    "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id) values($1,$2,'user',$3)",
    [f.organizationId, f.conversationId, member],
  );
  try {
    expect((await send(result)).status).toBe(404);
    expect((await waiting).body).toMatchObject({ kind: "refused" });
  } finally {
    await f.seed.query("delete from app.conversation_members where conversation_id=$1 and member_id=$2", [
      f.conversationId,
      member,
    ]);
  }
}, 30000);
it("allows a named personal agent and refuses another owner, a spent cap and an unconfirmed reconnect", async () => {
  const { seed, ownerId, agentId } = f;
  await seed.query("update app.agents set scope='personal',owner_user_id=$1 where id=$2", [ownerId, agentId]);
  try {
    const id = await fresh();
    expect((await cell(id, { op: "list" })).body).toMatchObject({
      kind: "roots",
      folders: [{ folderId: f.folderId }],
    });
    await seed.query("update app.agent_turns set tool_calls=$2 where event_id=$1", [
      id,
      MAX_TOOL_CALLS_PER_TURN,
    ]);
    expect((await cell(id, { op: "list" })).body).toMatchObject({ kind: "refused" });
    const adminId = (
      await seed.query("select user_id from app.org_members where user_id<>$1 limit 1", [ownerId])
    ).rows[0].user_id;
    const other = await fresh();
    await seed.query("update app.agent_turns set user_id=$1 where event_id=$2", [adminId, other]);
    expect((await cell(other, { op: "list" })).body).toMatchObject({ kind: "refused" });
    f.origin = await f.connect();
    const again = await fresh();
    expect((await cell(again, { op: "list" })).body).toEqual({ kind: "roots", folders: [] });
    expect((await f.post("consent", f.registration)).status).toBe(200);
    expect((await cell(again, { op: "list" })).body).toMatchObject({
      kind: "roots",
      folders: [{ folderId: f.folderId }],
    });
  } finally {
    await seed.query("update app.agents set scope='team',owner_user_id=null where id=$1", [agentId]);
  }
});
function write(): FolderWrite {
  return {
    op: "write",
    folderId: f.folderId,
    path,
    before: { kind: "existing", sha256: sha256Hex(text) },
    text: "New reviewed bytes",
  };
}
async function proposal() {
  const msg = await f.owner.request("POST", `/api/v1/conversations/${f.conversationId}/messages`, {
    body: "Please edit",
  });
  expect(msg.status).toBeLessThan(300);
  const original = await fresh();
  await f.seed.query("update app.agent_turns set message_id=$1 where event_id=$2", [
    (msg.body as { id: string }).id,
    original,
  ]);
  const reply = await cell(original, write());
  expect(reply.body).toMatchObject({ kind: "approval" });
  const approvalId = (reply.body.approval as { id: string }).id;
  const approval = (
    await f.seed.query("select action_hash,card_message_id from app.approval_requests where id=$1", [
      approvalId,
    ])
  ).rows[0];
  const actionHash = String(approval.action_hash);
  return { approvalId, actionHash, original, cardId: String(approval.card_message_id) };
}
const reviewPath = "/api/v1/local-folders/review";
it("reviews original bytes only with the owning human and commits one approved write without granting Read", async () => {
  const previousNonce = f.registration.nonce;
  const narrower = {
    ...f.registration,
    nonce: randomUUID(),
    revision: writeRevision,
    grants: [{ agentId: f.agentId, requesterId: f.ownerId, rights: ["write" as const] }],
  };
  expect((await f.post("consent", { ...narrower, previousNonce })).status).toBe(200);
  f.registration = narrower;
  const { approvalId, actionHash, original, cardId } = await proposal();
  const request = { approvalId, actionHash };
  const detail = await f.owner.request("GET", "/api/v1/approvals/" + approvalId);
  expect(detail.status).toBe(200);
  expect(JSON.stringify(detail.body)).toContain(write().text);
  const other = await f.admin.request("GET", "/api/v1/approvals/" + approvalId);
  expect(other.status).toBe(404);
  const card = await f.seed.query("select to_jsonb(c) as card from app.message_cards c where message_id=$1", [
    cardId,
  ]);
  expect(card.rowCount).toBe(1);
  const replay = await f.seed.query("select payload from app.stream_events");
  expect(replay.rowCount).toBeGreaterThan(0);
  const metadata = JSON.stringify([other.body, card.rows, replay.rows]);
  for (const value of [write().text, text, f.registration.alias, path, f.registration.nonce])
    expect(metadata).not.toContain(value);
  expect((await f.admin.request("POST", reviewPath, request)).status).toBe(404);
  const bot = await fetch(f.stack.baseUrl + reviewPath, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${f.cellToken}` },
    body: JSON.stringify(request),
  });
  expect(bot.status).toBe(401);
  const pending = f.owner.request("POST", reviewPath, request);
  const q = await command("review");
  const { send } = await q.claim();
  const review = {
    ...request,
    folderId: f.folderId,
    revision: writeRevision,
    path,
    before: { kind: "existing" as const, sha256: sha256Hex(text), text },
  };
  expect((await send(review)).status).toBe(200);
  const received = await pending;
  expect(received.body).toEqual(review);
  expect(
    (
      await f.owner.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        actionHash,
        outcome: "approved",
        scope: "once",
      })
    ).status,
  ).toBe(200);
  expect((await cell(original)).status).toBe(404);
  const turns = await f.seed.query("select event_id,tools from app.agent_turns where message_id=$1", [
    cardId,
  ]);
  expect(turns.rows).toHaveLength(1);
  expect(turns.rows[0].tools).toContain("ocw_local_folder");
  const eventId = String(turns.rows[0].event_id);
  expect((await cell(eventId)).body).toEqual(write());
  expect((await cell(eventId, { ...write(), text: "Different" })).body).toMatchObject({ kind: "refused" });
  const waiting = cell(eventId, write());
  const w = await command("write");
  const device = await w.claim();
  expect((await device.commit()).status).toBe(200);
  expect((await device.commit()).status).toBe(404);
  const receipt = { kind: "write" as const, path, sha256: sha256Hex(write().text) };
  expect((await device.send(receipt)).status).toBe(200);
  expect((await waiting).body).toEqual(receipt);
  expect((await cell(eventId, write())).body).toMatchObject({ kind: "refused" });
  expect((await cell(eventId, read())).body).toMatchObject({ kind: "refused" });
  const logs = await f.seed.query("select payload from app.stream_events");
  expect(JSON.stringify(logs.rows)).not.toContain(text);
  expect(JSON.stringify(logs.rows)).not.toContain(write().text);
}, 40000);
it("cannot deliver a late review after its owner closed the prompt", async () => {
  const { approvalId, actionHash } = await proposal();
  const request = { approvalId, actionHash };
  const pending = f.owner.request("POST", reviewPath, request);
  const q = await command("review");
  const { send } = await q.claim();
  expect(
    (
      await f.owner.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        actionHash,
        outcome: "denied",
      })
    ).status,
  ).toBe(200);
  const review = {
    ...request,
    folderId: f.folderId,
    revision: writeRevision,
    path,
    before: { kind: "existing" as const, sha256: sha256Hex(text), text },
  };
  expect((await send(review)).status).toBe(404);
  expect((await pending).status).toBe(404);
}, 30000);
async function approvedWrite() {
  const { approvalId, actionHash, cardId } = await proposal();
  const request = { approvalId, actionHash };
  const pending = f.owner.request("POST", reviewPath, request);
  const q = await command("review");
  const { send } = await q.claim();
  const review = {
    ...request,
    folderId: f.folderId,
    revision: writeRevision,
    path,
    before: { kind: "existing" as const, sha256: sha256Hex(text), text },
  };
  expect((await send(review)).status).toBe(200);
  expect((await pending).status).toBe(200);
  expect(
    (
      await f.owner.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        actionHash,
        outcome: "approved",
      })
    ).status,
  ).toBe(200);
  const turns = await f.seed.query("select event_id from app.agent_turns where message_id=$1", [cardId]);
  const eventId = String(turns.rows[0].event_id);
  const waiting = cell(eventId, write());
  const w = await command("write");
  const device = await w.claim();
  return { eventId, operationId: w.operationId, waiting, device };
}
it("prevents a staged write when Stop wins, while retaining a committed receipt through Stop and reconnect", async () => {
  const before = await approvedWrite();
  expect((await stop(before.eventId)).status).toBe(200);
  expect((await before.device.commit()).status).toBe(404);
  expect((await before.waiting).body).toMatchObject({ kind: "refused" });
  const after = await approvedWrite();
  expect((await after.device.commit()).status).toBe(200);
  expect((await stop(after.eventId)).status).toBe(200);
  f.origin = await f.connect();
  const receipt = { kind: "write" as const, path, sha256: sha256Hex(write().text) };
  const route = `operations/${after.operationId}/result`;
  const linkId = f.hub.folderConnection(f.deviceId)!.id;
  const reply = { linkId, permit: after.device.permit, result: receipt };
  expect((await f.post(route, reply)).status).toBe(200);
  expect((await f.post(route, reply)).status).toBe(200);
  expect((await f.post(route, { ...reply, result: { ...receipt, sha256: sha256Hex("late") } })).status).toBe(
    404,
  );
  expect((await after.waiting).body).toMatchObject({ kind: "refused" });
  expect((await f.post("consent", { ...f.registration, revision: 1 })).status).toBe(409);
  expect((await f.post("consent", f.registration)).status).toBe(200);
}, 45000);
it("revocation cancels a pending claim and never turns it into a usable grant", async () => {
  const { waiting, device } = await approvedWrite();
  const revoked = await f.owner.request("PATCH", `/api/v1/local-folders/${f.folderId}`, {
    agentId: f.agentId,
    revision: writeRevision,
    rights: null,
  });
  expect(revoked.status).toBe(200);
  expect((await device.commit()).status).toBe(404);
  expect((await waiting).body).toMatchObject({ kind: "refused" });
  expect((await cell(await fresh(), { op: "list" })).body).toEqual({ kind: "roots", folders: [] });
}, 30000);
