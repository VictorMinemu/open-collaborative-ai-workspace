import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import {
  type agentTurns,
  agentVaultGrants,
  keyUseGrants,
  keyUseRequests,
  type Tx,
  tenantOf,
  vaultItems,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { activeApprovalTask, approvalParent } from "../approval";
import type { PermissionService } from "../organization";
import { applicablePolicies, approvalFactsFor, loadToolApprovalPolicies } from "../tool-approval";
import { basicCredentialsFor, effectiveVaultItems } from "./service";
import { appendKeyEvent } from "./use-history";
import { keyBinding, keyDigest } from "./use-matcher";

interface SignInKeyInput {
  turn: typeof agentTurns.$inferSelect;
  service: string;
  origin: string;
  profileId: string;
  profileRevision: number;
  generation: string;
  mailboxId: string;
  vaultItemId: string;
  endpoint: string;
  validity: number;
  expiresAt: string;
}
export async function signInKeyAuthority(core: Core, tx: Tx, perms: PermissionService, p: SignInKeyInput) {
  const { userId, organizationId } = tenantOf(tx),
    { turn } = p;
  if (
    !userId ||
    userId !== turn.userId ||
    turn.stoppedAt ||
    turn.organizationId !== organizationId ||
    !turn.tools.includes(BUILTIN_TOOLS.browserSignIn)
  )
    return null;
  const [row] = await tx
    .select()
    .from(vaultItems)
    .where(
      and(
        eq(vaultItems.id, p.vaultItemId),
        eq(vaultItems.scope, "personal"),
        eq(vaultItems.ownerUserId, userId),
        eq(vaultItems.kind, "basic"),
      ),
    )
    .for("share");
  if (!row || row.allowedPathPrefix || !row.allowedHosts.includes(p.endpoint)) return null;
  const [grant] = await tx
    .select({ agentId: agentVaultGrants.agentId })
    .from(agentVaultGrants)
    .where(and(eq(agentVaultGrants.agentId, turn.agentId), eq(agentVaultGrants.vaultItemId, row.id)))
    .for("share");
  if (
    !grant ||
    !(await effectiveVaultItems(tx, perms, { humanUserId: userId, agentId: turn.agentId })).some(
      (k) => k.id === row.id,
    )
  )
    return null;
  const parent = await approvalParent(tx, turn.eventId);
  const task = await activeApprovalTask(tx, turn);
  if ((turn.taskId && !task) || parent) return null;
  const rules = applicablePolicies(
    await loadToolApprovalPolicies(tx),
    await approvalFactsFor(tx, { agentId: turn.agentId, userId }),
    BUILTIN_TOOLS.browserSignIn,
  );
  const key = core.env.OCW_ENCRYPTION_KEY;
  const actionHash = keyDigest(key, [
    turn.eventId,
    p.generation,
    p.service,
    p.profileId,
    p.profileRevision,
    p.mailboxId,
    p.endpoint,
    p.validity,
  ]);
  const binding = keyBinding(key, {
    organizationId,
    userId,
    agentId: turn.agentId,
    conversationId: turn.conversationId,
    vaultItemId: row.id,
    revision: row.revision,
    readers: [userId],
    shareId: null,
    taskId: turn.taskId,
    helperId: null,
    parentId: null,
    purpose: "signin.mail",
    origin: p.origin,
    operation: "mail",
    account: "personal:basic",
    hosts: row.allowedHosts,
    path: null,
    actionHash,
    policies: rules.map((r) => `${r.id}:${r.version}`),
    tainted: turn.tainted || !!task?.tainted,
  });
  return { binding, actionHash, alias: row.name, revision: row.revision };
}

/** A one-time, independently verified personal use, consumed before the
 * restricted verifier starts. This creates no continuation or reusable scope. */
export async function claimSignInKey(
  core: Core,
  tx: Tx,
  perms: PermissionService,
  p: SignInKeyInput,
  expected: string,
) {
  const live = await signInKeyAuthority(core, tx, perms, p);
  if (!live || live.binding !== expected || Date.parse(p.expiresAt) <= Date.now()) return null;
  const { turn, origin, vaultItemId, expiresAt } = p;
  const { organizationId, userId, agentId, eventId, conversationId, taskId } = turn;
  const creds = await basicCredentialsFor(core, tx, perms, { userId, vaultItemId });
  if (
    !creds.ok ||
    creds.item.ownerUserId !== userId ||
    creds.item.scope !== "personal" ||
    creds.item.revision !== live.revision ||
    creds.privateAllow.length
  )
    return null;
  const now = new Date().toISOString();
  const [request] = await tx
    .insert(keyUseRequests)
    .values({
      organizationId,
      userId,
      agentId,
      eventId,
      conversationId,
      taskId,
      origin,
      vaultItemId,
      expiresAt,
      revision: live.revision,
      binding: live.binding,
      actionHash: live.actionHash,
      operation: "mail",
      status: "consumed",
      decidedAt: now,
    })
    .returning();
  if (!request) throw new Error("Unable to reserve mailbox");
  const claimId = randomUUID();
  const [grant] = await tx
    .insert(keyUseGrants)
    .values({
      organizationId,
      userId,
      requestId: request.id,
      binding: live.binding,
      scope: "once",
      consumedAt: now,
      expiresAt,
      claimId,
    })
    .returning({ id: keyUseGrants.id });
  if (!grant) throw new Error("Unable to confirm mailbox");
  await appendKeyEvent(tx, core, request, "granted", grant.id);
  await appendKeyEvent(tx, core, request, "claimed", grant.id, claimId);
  return { claimId, creds };
}
