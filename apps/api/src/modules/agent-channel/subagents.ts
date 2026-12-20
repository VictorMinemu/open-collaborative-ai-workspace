import { type AgentChannelSubagentLaunch, HelperName } from "@ocw/contracts";
import { helperBatches as B, taskHelpers as H, botTasks as K, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { backgroundRequest } from "../../lib/background-request";
import { privateTurnPolicy } from "../bot-capabilities";
import type { PermissionService } from "../organization";
import { refusedBackground } from "./background-command";
import type { AgentTurnRow } from "./claim";
import { selectPrivateConnection } from "./private-capabilities";
import { helperReply, MAX_HELPERS, queueHelper, roomForHelper, taskHelpers } from "./subagent-queue";
import { refreshTaskCard } from "./task-card";
import type { BotTaskRow } from "./tasks";

export type HelperDeps = { core: Core; perms: PermissionService };
export function helperPolicy(
  tx: Tx,
  deps: HelperDeps,
  task: BotTaskRow,
  parentEventId: string,
  pin?: string,
) {
  return privateTurnPolicy(tx, deps.core, deps.perms, {
    kind: "helper",
    agentId: task.agentId,
    conversationId: task.conversationId,
    taskId: task.id,
    parentEventId,
    ...(pin ? { pin } : {}),
  });
}
export async function launchHelper(
  tx: Tx,
  deps: HelperDeps,
  task: BotTaskRow,
  turn: AgentTurnRow,
  input: AgentChannelSubagentLaunch,
) {
  const { core } = deps;
  const { organizationId, userId, agentId, conversationId, eventId: parentEventId } = turn;
  const taskId = task.id;
  const identity = { organizationId, userId, agentId, conversationId, taskId, parentEventId };
  const name = HelperName.safeParse(input.name.normalize("NFKC").replace(/ +/gu, " ").trim());
  if (!name.success) return refusedBackground("invalid_request");
  const normalizedName = name.data.toUpperCase().toLowerCase();
  const request = await backgroundRequest(tx, input.requestId, "helper.launch", { ...identity, ...input });
  const rows = await taskHelpers(tx, task.id, true);
  const policy = await helperPolicy(tx, deps, task, parentEventId);
  if (!policy) return refusedBackground("not_in_turn");
  if (request.previous) {
    const old = rows.find((h) => h.id === request.previous);
    return old ? helperReply(old) : refusedBackground("conflict");
  }
  if (!(await selectPrivateConnection(tx, deps, "helper"))) return refusedBackground("unsupported");
  if (rows.some((h) => h.normalizedName === normalizedName)) return refusedBackground("name_conflict");
  if (rows.length >= MAX_HELPERS || !(await roomForHelper(tx, task, policy.dailyLimit)))
    return refusedBackground("limit");
  const references = input.references ?? [];
  if (
    references.length &&
    !(await core.checkBackgroundEvidence?.(
      tx,
      { agentId, conversationId, taskId, eventId: parentEventId },
      references,
    ))
  )
    return refusedBackground("invalid_evidence");
  const [batch] = await tx
    .select()
    .from(B)
    .where(and(eq(B.taskId, taskId), isNull(B.consumedAt)))
    .for("update");
  if (batch && batch.parentEventId !== parentEventId) return refusedBackground("busy");
  const [current] = batch
    ? await tx.update(B).set({ readyAt: null }).where(eq(B.id, batch.id)).returning()
    : await tx.insert(B).values(identity).returning();
  if (!current) throw new Error("Missing helper batch");
  const [helper] = await tx
    .insert(H)
    .values({
      ...identity,
      batchId: current.id,
      slot: rows.length + 1,
      name: name.data,
      normalizedName,
      assignment: input.assignment,
      references,
      sequence: 1,
    })
    .returning();
  if (!helper) throw new Error("Missing helper");
  await tx.update(K).set({ helpersAttached: true }).where(eq(K.id, task.id));
  await queueHelper(tx, core, helper);
  await request.save(helper.id);
  await refreshTaskCard(tx, core, task);
  return helperReply(helper);
}
