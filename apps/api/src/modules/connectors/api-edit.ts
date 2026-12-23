import { ApiConnectorDefinition, canonicalJson, Id } from "@ocw/contracts";
import { apiConnectorDrafts, connectRequests, mcpServers, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden } from "../../lib/errors";
import {
  apiEditAccounts,
  apiToolChanges,
  closeApiDraft,
  loadApiDraft,
  verifyApiDefinition,
} from "./api-drafts";
import {
  createApiConnectorVersion,
  latestApiVersion,
  mayEditApiConnector,
  moveAccountsToVersion,
} from "./api-versions";

const Update = z.strictObject({
  kind: z.literal("update"),
  draftId: Id,
  draftSha256: z.string().regex(/^[a-f0-9]{64}$/),
  accountIds: z.array(Id),
});
const changed = () => conflict("The connection changed. Review the current version.", "edit_conflict");

export function apiEditHash({
  requestId,
  serverId,
  draftId,
  draftSha256,
  accountIds,
}: {
  requestId: string;
  serverId: string;
  draftId: string;
  draftSha256: string;
  accountIds: readonly string[];
}) {
  return sha256Hex(
    canonicalJson({
      requestId,
      serverId,
      draftId,
      draftSha256,
      accountIds: [...accountIds].sort(),
      kind: "update",
    }),
  );
}

async function reviewedEdit(tx: Tx, requestId: string, actionHash: string, lock = false) {
  const query = tx.select().from(connectRequests).where(eq(connectRequests.id, requestId));
  const [row] = await (lock ? query.for("update") : query);
  if (
    !row?.serverId ||
    row.widget !== "confirm" ||
    row.state !== "idle" ||
    row.actionHash !== actionHash ||
    (row.expiresAt && Date.parse(row.expiresAt) <= Date.now())
  )
    throw changed();
  const parsed = Update.safeParse(row.change);
  if (!parsed.success || apiEditHash({ ...parsed.data, requestId, serverId: row.serverId }) !== actionHash)
    throw changed();
  const { draftId, draftSha256, accountIds } = parsed.data;
  if (lock)
    await tx
      .select({ id: apiConnectorDrafts.id })
      .from(apiConnectorDrafts)
      .where(and(eq(apiConnectorDrafts.id, draftId), eq(apiConnectorDrafts.connectRequestId, requestId)))
      .for("update");
  const draft = await loadApiDraft(tx, draftId);
  if (
    draft?.state !== "staged" ||
    draft.serverId !== row.serverId ||
    draft.connectRequestId !== requestId ||
    draft.draftSha256 !== draftSha256 ||
    sha256Hex(canonicalJson(draft.payload)) !== draftSha256 ||
    Date.parse(draft.expiresAt) <= Date.now()
  )
    throw changed();
  return { draft, accountIds, serverId: row.serverId };
}

export async function cancelApiEdit(tx: Tx, requestId: string, actionHash: string) {
  const { draft } = await reviewedEdit(tx, requestId, actionHash, true);
  await closeApiDraft(tx, draft.id, "superseded");
}

/** No network inside the publication transaction. A stale preview, lost permission
 * or failed card transition rolls back the version, pins and audits together. */
export async function saveApiConnectorEdit(
  core: Core,
  ctx: { organizationId: string; userId: string },
  input: {
    requestId: string;
    actionHash: string;
    complete: (tx: Tx, serverId: string, accountIds: string[]) => Promise<boolean>;
  },
) {
  const { requestId, actionHash } = input;
  const snapshot = await core.db.withTenant(ctx, (tx) => reviewedEdit(tx, requestId, actionHash));
  await verifyApiDefinition(core, snapshot.draft.payload);
  return core.db.withTenant(ctx, async (tx) => {
    const { draft, accountIds, serverId } = await reviewedEdit(tx, requestId, actionHash, true);
    await tx.select({ id: mcpServers.id }).from(mcpServers).where(eq(mcpServers.id, serverId)).for("update");
    if (!(await mayEditApiConnector(tx, { serverId, userId: ctx.userId }, core)))
      throw forbidden("Cannot edit this connection.", "not_editor");
    const base = await latestApiVersion(tx, serverId);
    if (!base || base.id !== draft.baseVersionId) throw changed();
    const { own, managed } = await apiEditAccounts(tx, serverId, core);
    const current = [...own, ...managed.map((a) => a.accountId)].sort();
    if (canonicalJson(current) !== canonicalJson([...accountIds].sort())) throw changed();
    const changes = apiToolChanges(ApiConnectorDefinition.parse(base.definition), draft.payload);
    const version = await createApiConnectorVersion(
      tx,
      {
        serverId,
        definition: draft.payload,
        source: draft.source,
        outsideContent: draft.outsideContent,
        origin: "editor",
        authorUserId: ctx.userId,
        authorAgentId: draft.agentId,
      },
      core,
    );
    // Deduplication can return a historical version without publishing it.
    // Never move pins behind the live catalog and its approval fingerprint.
    if (version.seq < base.seq) throw changed();
    await moveAccountsToVersion(tx, { serverId, versionId: version.id, accountIds }, core);
    await closeApiDraft(tx, draft.id, "saved");
    await core.audit.record(tx, {
      action: "connector.api_edited",
      resourceType: "mcp_server",
      resourceId: serverId,
      metadata: {
        serverId,
        fromVersionId: base.id,
        toVersionId: version.id,
        moved: accountIds.length,
        added: changes.added.length,
        removed: changes.removed.length,
        changed: changes.changed.length,
      },
    });
    if (!(await input.complete(tx, serverId, accountIds))) throw changed();
    return { serverId, versionId: version.id, accountIds };
  });
}
