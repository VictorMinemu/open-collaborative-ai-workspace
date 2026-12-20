import { randomUUID } from "node:crypto";
import { canonicalJson, FolderCallClaim, FolderWrite, type LocalFolderApproval } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { folderProposal, queueFolderCall, recordReviewedFolder } from "../local-folders";
import { type FolderStack, folderStack } from "../local-folders/testing";

let f: FolderStack;
const path = "private-note.md";
const secret = "original from my laptop";
let call: FolderWrite;
const tool = "ocw_local_folder";
beforeAll(async () => {
  f = await folderStack();
  call = FolderWrite.parse({
    op: "write",
    folderId: f.folderId,
    path,
    text: "proposed change",
    before: { kind: "existing", sha256: sha256Hex(secret) },
  });
  await f.seed.query("update app.local_folder_grants set rights=array['write'] where folder_id=$1", [
    f.folderId,
  ]);
}, 240000);
afterAll(async () => {
  await f?.close();
});
async function fresh(target = call) {
  const eventId = randomUUID();
  const msg = await f.owner.request("POST", "/api/v1/conversations/" + f.conversationId + "/messages", {
    body: "Review the change",
  });
  expect(msg.status).toBeLessThan(300);
  await f.turn(eventId);
  await f.seed.query("update app.agent_turns set message_id=$1 where event_id=$2", [
    (msg.body as { id: string }).id,
    eventId,
  ]);
  const turn = { eventId, agentId: f.agentId };
  const proposal = await f.core.db.withTenant(f.tenant, (tx) => folderProposal(tx, f.services, turn, target));
  return { turn, proposal };
}
async function ask(
  action: LocalFolderApproval,
  override: Partial<LocalFolderApproval> = {},
  eventId = action.eventId,
) {
  return f.core.db.withTenant(f.tenant, (tx) =>
    f.stack.built.toolApprovals.approvalForCall(tx, {
      turn: { eventId, agentId: f.agentId },
      tool,
      floor: "always",
      args: { ...action, ...override },
      toolCallId: randomUUID(),
      source: { kind: "builtin", id: null, target: null },
    }),
  );
}
async function pending(action: LocalFolderApproval) {
  const outcome = await ask(action);
  expect(outcome.kind).toBe("required");
  if (outcome.kind !== "required") throw Error("missing approval");
  const id = outcome.approvalId;
  const row = (await f.seed.query("select * from app.approval_requests where id=$1", [id])).rows[0];
  return { id, actionHash: String(row.action_hash), cardMessageId: String(row.card_message_id) };
}
function decide(id: string, actionHash: string, scope?: string) {
  return f.owner.request("POST", "/api/v1/approvals/" + id + "/decision", {
    outcome: "approved",
    actionHash,
    ...(scope ? { scope } : {}),
  });
}
async function reviewed(action: LocalFolderApproval, id: string, hash: string, original = secret) {
  const review = {
    folderId: f.folderId,
    path,
    approvalId: id,
    actionHash: hash,
    revision: 1,
    before: { kind: "existing" as const, sha256: sha256Hex(secret), text: original },
  };
  const op = await f.core.db.withTenant(f.tenant, (tx) =>
    queueFolderCall(tx, f.services, {
      kind: "review",
      review: { approvalId: id, actionHash: hash },
      call: action.call,
      revision: 1,
      eventId: action.eventId,
      agentId: action.agentId,
    }),
  );
  if (!op) return false;
  const linkId = f.hub.folderConnection(f.deviceId)!.id;
  const route = "operations/" + op;
  const claim = FolderCallClaim.parse(await (await f.post(route + "/claim", { linkId })).json());
  const response = await f.post(route + "/result", {
    linkId,
    permit: { nonce: claim.nonce, actionHash: claim.actionHash, revision: claim.revision },
    result: review,
  });
  if (!response.ok) return false;
  return f.core.db.withTenant(f.tenant, (tx) => recordReviewedFolder(tx, f.services, action, review));
}
it("requires an owner-only full review, refuses broad decisions and consumes the exact request once", async () => {
  const action = (await fresh()).proposal!;
  expect(action).toMatchObject({
    call,
    agentId: f.agentId,
    requesterId: f.ownerId,
    deviceId: f.deviceId,
    generation: 0,
  });
  const { id, actionHash } = await pending(action);
  expect((await f.admin.request("GET", "/api/v1/approvals/" + id)).status).toBe(404);
  const { body } = await f.owner.request("GET", "/api/v1/approvals/" + id);
  expect(body).toMatchObject({
    view: {
      type: "tool_call",
      folder: { alias: f.registration.alias, call, revision: 1 },
      source: { kind: "local_folder" },
    },
  });
  expect(JSON.stringify(body)).not.toContain(secret);
  expect((await decide(id, actionHash)).status).toBe(409);
  for (const forged of [secret.slice(0, -1), "wrong", "x".repeat(65537)])
    expect(await reviewed(action, id, actionHash, forged)).toBe(false);
  expect(await reviewed(action, id, actionHash)).toBe(true);
  for (const scope of ["task", "hour", "always"])
    expect((await decide(id, actionHash, scope)).status).toBeGreaterThanOrEqual(400);
  expect((await decide(id, actionHash, "once")).status).toBe(200);
  for (const override of [
    { organizationId: randomUUID() },
    { requesterId: randomUUID() },
    { deviceId: randomUUID() },
    { agentId: randomUUID() },
    { revision: 2 },
    { generation: 1 },
    { bytes: 0 },
    { sha256: "1".repeat(64) },
    { call: { ...call, path: "another.md" } },
    { call: { ...call, mode: 511 } },
    { call: { ...call, text: "changed" } },
  ]) {
    expect((await ask(action, override)).kind).not.toBe("grant");
  }
  const outcomes = await Promise.all([ask(action), ask(action)]);
  expect(outcomes.filter((r) => r.kind === "grant")).toEqual([{ kind: "grant", approvalId: id }]);
  expect((await ask(action)).kind).not.toBe("grant");
  const events = await f.seed.query("select payload from app.stream_events");
  expect(JSON.stringify(events.rows)).not.toContain(call.text);
  expect(JSON.stringify(events.rows)).not.toContain(secret);
  const stored = (
    await f.seed.query("select arguments_canonical from app.tool_call_approvals where action_hash=$1", [
      actionHash,
    ])
  ).rows[0];
  expect(stored.arguments_canonical).toBe(canonicalJson(action));
});
it("rejects escaped overflow, automation and stale or tainted source turns", async () => {
  expect((await fresh({ ...call, text: '"'.repeat(17000) })).proposal).toBeNull();
  const action = (await fresh()).proposal!;
  await f.seed.query("update app.agent_turns set origin_kind='automation' where event_id=$1", [
    action.eventId,
  ]);
  expect((await ask(action)).kind).toBe("refused");
  await f.seed.query("update app.agent_turns set origin_kind='mention',tainted=true where event_id=$1", [
    action.eventId,
  ]);
  expect((await ask(action)).kind).toBe("refused");
});
it("closes the pending request with its grant and refuses a late review", async () => {
  const action = (await fresh()).proposal!;
  const { id, actionHash } = await pending(action);
  expect(
    (await f.owner.request("DELETE", "/api/v1/local-folders/" + f.folderId, { revision: 1 })).status,
  ).toBe(200);
  expect(await reviewed(action, id, actionHash)).toBe(false);
  expect((await decide(id, actionHash)).status).toBe(409);
  const row = (await f.seed.query("select status from app.approval_requests where id=$1", [id])).rows[0];
  expect(row.status).toBe("failed");
});
