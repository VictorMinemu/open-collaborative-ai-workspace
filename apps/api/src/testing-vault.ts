import {
  KeyUses,
  keyUseAction,
  PRIVATE_CONFIRMATION_HEADER,
  type PrivateAction,
  vaultAgentsAction,
  vaultCreateAction,
  vaultUpdateAction,
} from "@ocw/contracts";
import type pg from "pg";
import type { TestClient } from "./testing";

/** Real password check and single-use proof for this one synthetic member's action. */
export async function privateProof(client: TestClient, currentPassword: string, action: PrivateAction) {
  const check = await client.request("POST", "/api/v1/me/private-actions", { currentPassword, action });
  if (check.status !== 200 || typeof check.body?.proof !== "string")
    throw new Error(`Private verification failed (${check.status})`);
  return { headers: { [PRIVATE_CONFIRMATION_HEADER]: check.body.proof } };
}

export async function confirmedVault(
  client: TestClient,
  currentPassword: string,
  method: "POST" | "PATCH" | "PUT",
  path: string,
  input: unknown,
) {
  if (method === "POST")
    return client.request(
      method,
      path,
      input,
      await privateProof(client, currentPassword, await vaultCreateAction(input)),
    );
  const resource = path.replace(/\/agents$/, "");
  const current = await client.request("GET", resource);
  const id = current.body?.id,
    revision = current.body?.revision;
  if (typeof id !== "string" || typeof revision !== "number")
    throw new Error("The fixture cannot access this key");
  if (!input || typeof input !== "object") throw new Error("Missing key edit");
  const change = { ...input, expectedRevision: revision };
  const action =
    method === "PATCH"
      ? await vaultUpdateAction(id, revision, change)
      : await vaultAgentsAction(id, revision, (input as { agentIds: string[] }).agentIds);
  return client.request(method, path, change, await privateProof(client, currentPassword, action));
}

/** Advance exactly one synthetic pending request through both human routes. The return
 * value is the server-issued event ID, never supplied by either reviewer. */
export async function approveFixtureUse(
  su: pg.Client,
  owner: TestClient,
  currentPassword: string,
  sourceEventId: string,
  vaultItemId: string,
  policy: "requester" | "none",
): Promise<string> {
  const active = await owner.request("GET", "/api/v1/keychain/uses");
  const pending = KeyUses.parse(active.body).pending.find((r) => r.item.id === vaultItemId);
  if (!pending) throw new Error("Expected one owner's pending use");
  const state = async () =>
    (
      await su.query<{
        approval_id: string | null;
        continuation_id: string | null;
        action_hash: string | null;
      }>(
        `select u.approval_id, u.continuation_id, a.action_hash from app.key_use_requests u
    left join app.approval_requests a on a.id = u.approval_id and a.organization_id = u.organization_id
    where u.id=$1 and u.event_id=$2 and u.vault_item_id=$3`,
        [pending.id, sourceEventId, vaultItemId],
      )
    ).rows[0];
  const row = await state();
  if (!row || row.continuation_id || (policy === "requester") !== !!row.approval_id)
    throw new Error("Unexpected policy at the private gate");
  const proof = await privateProof(
    owner,
    currentPassword,
    await keyUseAction(pending.id, pending.item.revision, pending.actionHash, "once"),
  );
  const decision = await owner.request(
    "POST",
    `/api/v1/keychain/uses/${pending.id}/decision`,
    { decision: "allow", actionHash: pending.actionHash, scope: "once" },
    proof,
  );
  if (decision.status !== 200) throw new Error(`Private owner decision failed (${decision.status})`);
  if (row.approval_id) {
    if ((await state())?.continuation_id)
      throw new Error("The private decision incorrectly released a policy review");
    const review = await owner.request("POST", `/api/v1/approvals/${row.approval_id}/decision`, {
      outcome: "approved",
      actionHash: row.action_hash,
    });
    if (review.status !== 200) throw new Error(`Explicit action approval failed (${review.status})`);
  }
  const eventId = (await state())?.continuation_id;
  if (!eventId || eventId === sourceEventId) throw new Error("Expected a new approved return");
  return eventId;
}
