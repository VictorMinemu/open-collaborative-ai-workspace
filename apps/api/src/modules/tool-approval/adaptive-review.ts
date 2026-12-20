import {
  AdaptiveReview,
  canonicalJson,
  InventoryArguments,
  isPrivateBotChat,
  PRIVATE_BOT_CHAT_KINDS,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  adaptiveDecisions,
  adaptivePredictions,
  adaptiveRules,
  agentTurns,
  approvalRequests,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { type ApprovalRow, approvalParent } from "../approval";
import { convTopic, createConversationAccess } from "../chat";
import { inventoryCall } from "./adaptive-descriptor";
import {
  type AdaptiveRuleRow,
  adaptiveChanged,
  currentAdaptiveRule,
  digest,
  lockAdaptiveSources,
} from "./adaptive-identity";
import type { ToolCallRow } from "./kind";
import type { ApprovalForCallInput } from "./request";

type Turn = typeof agentTurns.$inferSelect;
const PREFIX = "adaptive_v1.";
export function adaptiveMarker(t: Pick<ToolCallRow, "consentBinding">) {
  return t.consentBinding?.startsWith(PREFIX) === true;
}
function occurrence(row: AdaptiveRuleRow, t: Turn) {
  return digest([
    "adaptive.manual",
    1,
    row.organizationId,
    row.partitionDigest,
    row.revision,
    t.eventId,
    t.messageId,
    t.conversationId,
    t.userId,
    t.agentId,
  ]);
}
function clean(t: Turn) {
  return (
    !t.tainted &&
    !t.memberData &&
    !t.sessionOutputRead &&
    !t.stoppedAt &&
    !t.taskId &&
    !t.chainId &&
    t.chainDepth === 0 &&
    !t.answeringHopId &&
    !t.returningHopId &&
    t.contextReads === 0 &&
    t.attachmentReads === 0 &&
    t.webCalls === 0 &&
    t.sandboxCalls === 0 &&
    isPrivateBotChat(t.conversationKind)
  );
}
async function sourceCurrent(core: Core, tx: Tx, t: Turn, tool: string) {
  if (
    !clean(t) ||
    t.originKind !== "mention" ||
    t.originRef ||
    !t.tools.includes(tool) ||
    (await approvalParent(tx, t.eventId))
  )
    return false;
  const proof = await tx.execute(sql`select app.delegation_message_current(${t.messageId}) valid`);
  return (
    proof.rows[0]?.valid === true &&
    (await createConversationAccess(core).isReadable(tx, t.userId, t.conversationId, {
      kinds: PRIVATE_BOT_CHAT_KINDS,
    }))
  );
}
export interface ManualLookup {
  kind: "manual";
  row: AdaptiveRuleRow;
  occurrence: string;
  marker: string;
  returning: string | null;
}
type AdditionalReview = ManualLookup | { kind: "ordinary" | "refuse" } | null;
const refuse = { kind: "refuse" } as const;
const ordinary = { kind: "ordinary" } as const;

/** Only the credential-free connector proxy may prepare this decision. No
 * client supplies a descriptor, a reviewer, an event parent or an approval id. */
export async function adaptiveReviewForCall(
  core: Core | undefined,
  tx: Tx,
  t: Turn,
  c: ApprovalForCallInput,
  mandatory: boolean,
): Promise<AdditionalReview> {
  if (c.source.kind !== "mcp" || !c.source.id || !c.tool.endsWith("__read_record")) return null;
  const scope = and(
    eq(adaptiveRules.agentId, t.agentId),
    eq(adaptiveRules.requesterId, t.userId),
    eq(adaptiveRules.installationId, c.source.id),
    isNotNull(adaptiveRules.enrolledAt),
  );
  if (!c.inventory) {
    const [matched] = await tx.select({ id: adaptiveRules.id }).from(adaptiveRules).where(scope).limit(1);
    return matched ? refuse : null;
  }
  if (!core || t.doneAt || t.stoppedAt || c.connectionId || c.defaultAccount) return refuse;
  const args = InventoryArguments.safeParse(c.args);
  if (!args.success) return refuse;
  await lockAdaptiveSources(tx, [t.userId]);
  const [row] = await tx
    .select()
    .from(adaptiveRules)
    .where(scope)
    .orderBy(desc(adaptiveRules.version))
    .limit(1)
    .for("update");
  const [linked] = await tx
    .select({ request: approvalRequests, source: agentTurns, prediction: adaptivePredictions })
    .from(approvalRequests)
    .innerJoin(adaptivePredictions, eq(adaptivePredictions.approvalId, approvalRequests.id))
    .innerJoin(agentTurns, eq(agentTurns.eventId, approvalRequests.eventId))
    .where(and(eq(approvalRequests.cardMessageId, t.messageId), eq(approvalRequests.kind, TOOL_CALL_KIND)));
  // A different input on the return event is never a new clean request.
  if (
    linked &&
    (linked.request.status !== "approved" ||
      linked.request.consumedAt ||
      linked.source.agentId !== t.agentId ||
      linked.source.userId !== t.userId ||
      linked.source.conversationId !== t.conversationId ||
      linked.prediction.ruleId !== row?.id)
  )
    return refuse;
  const fallback = linked ? refuse : ordinary;
  if (
    !row ||
    row.suspendedAt ||
    row.endedAt ||
    row.recordId !== args.data.id ||
    mandatory ||
    !clean(t) ||
    (await approvalParent(tx, t.eventId))
  )
    return fallback;
  const source = linked?.source ?? t;
  if (!(await sourceCurrent(core, tx, source, c.tool))) return fallback;
  try {
    const live = await currentAdaptiveRule(core, tx, row);
    if (
      live.mandatory ||
      c.tool !== live.tool.openclawName ||
      c.source.target !== live.server.safeName ||
      !inventoryCall({
        ...live,
        allowed: core.env.OCW_INVENTORY_ENDPOINTS,
        args: args.data,
        account: null,
        outside: false,
      })
    )
      return fallback;
    const token = occurrence(row, source);
    if (linked && token !== linked.prediction.occurrenceDigest) return refuse;
    return {
      kind: "manual",
      row,
      occurrence: token,
      marker: PREFIX + token,
      returning: linked?.request.id ?? null,
    };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return error.statusCode === 404 ? refuse : fallback;
  }
}

/** Owner-only rows stay under restrictive RLS. The sole cross-person
 * projection requires membership in this exact disclosed voter set, then
 * recomputes live eligibility. The transaction actor and audit never change. */
async function asRequestOwner<T>(
  tx: Tx,
  row: ApprovalRow,
  t: ToolCallRow,
  work: () => Promise<T>,
): Promise<T | null> {
  const ctx = tenantOf(tx);
  if (
    !ctx.userId ||
    row.kind !== TOOL_CALL_KIND ||
    row.mode !== "grant" ||
    row.organizationId !== ctx.organizationId ||
    row.requestedForUserId !== t.requestedForUserId ||
    row.requestedByAgentId !== t.agentId ||
    row.resourceId !== t.id ||
    row.eventId !== t.eventId ||
    !adaptiveMarker(t)
  )
    return null;
  if (ctx.userId !== t.requestedForUserId) {
    const allowed = await tx.execute(sql`select app.adaptive_invited(${row.id}) as allowed`);
    if (allowed.rows[0]?.allowed !== true) return null;
  }
  const lens = await tx.execute(sql`select current_setting('app.user_id',true) as id`);
  const previous = String(lens.rows[0]?.id ?? "");
  if (previous !== t.requestedForUserId)
    await tx.execute(sql`select set_config('app.user_id',${t.requestedForUserId},true)`);
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  } finally {
    if (previous !== t.requestedForUserId)
      await tx.execute(sql`select set_config('app.user_id',${previous},true)`);
  }
}
export async function lockAdaptiveReview(core: Core, tx: Tx, row: ApprovalRow, t: ToolCallRow) {
  await asRequestOwner(tx, row, t, async () => {
    await core.realtime.lockStreams(tx, [convTopic(t.conversationId)]);
    await tx
      .select({ id: agentTurns.eventId })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, t.eventId))
      .for("update");
    await lockAdaptiveSources(tx, [
      t.requestedForUserId,
      ...(tenantOf(tx).userId ? [String(tenantOf(tx).userId)] : []),
    ]);
  });
}
export async function adaptiveReviewState(core: Core, tx: Tx, row: ApprovalRow, t: ToolCallRow) {
  return asRequestOwner(tx, row, t, async () => {
    const [item] = await tx
      .select({ p: adaptivePredictions, r: adaptiveRules, source: agentTurns, d: adaptiveDecisions })
      .from(adaptivePredictions)
      .innerJoin(adaptiveRules, eq(adaptiveRules.id, adaptivePredictions.ruleId))
      .innerJoin(agentTurns, eq(agentTurns.eventId, adaptivePredictions.eventId))
      .leftJoin(adaptiveDecisions, eq(adaptiveDecisions.predictionId, adaptivePredictions.id))
      .where(eq(adaptivePredictions.approvalId, row.id));
    if (!item) throw adaptiveChanged();
    const { p, r, source, d } = item;
    if (
      !r.enrolledAt ||
      !p.eligible ||
      p.mode !== "manual" ||
      p.partitionDigest !== r.partitionDigest ||
      p.actionDigest !== row.actionHash ||
      p.actionDigest !== t.actionHash ||
      p.eventId !== t.eventId ||
      t.sourceId !== r.installationId ||
      t.sourceKind !== "mcp" ||
      t.connectionId ||
      t.policyId ||
      t.tainted ||
      t.requesterDecides ||
      source.userId !== r.requesterId ||
      source.agentId !== r.agentId ||
      source.conversationId !== t.conversationId ||
      t.consentBinding !== PREFIX + p.occurrenceDigest ||
      p.occurrenceDigest !== occurrence(r, source) ||
      t.argumentsCanonical !== canonicalJson({ id: r.recordId }) ||
      !(await sourceCurrent(core, tx, source, t.tool))
    )
      throw adaptiveChanged();
    const live = await currentAdaptiveRule(core, tx, r);
    if (live.mandatory || t.target !== live.server.safeName || t.tool !== live.tool.openclawName)
      throw adaptiveChanged();
    const eligible = live.reviewers.map((v) => v.id);
    const { operation, installation, destination } = live.public;
    const review = AdaptiveReview.parse({
      ruleId: r.id,
      revision: r.revision,
      installation,
      operation,
      destination,
      arguments: { id: r.recordId },
    });
    return {
      review,
      eligible,
      canDecide: (viewer: string) => !d && row.status === "pending" && eligible.includes(viewer),
      approved:
        !!d &&
        d.reviewerId === row.decidedBy &&
        d.outcome === "approved" &&
        eligible.includes(d.reviewerId) &&
        d.actionDigest === p.actionDigest,
    };
  });
}
