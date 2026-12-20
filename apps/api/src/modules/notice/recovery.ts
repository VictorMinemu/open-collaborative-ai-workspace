import {
  BACKGROUND_ATTENTION,
  FAILURE_SENTENCES,
  modelRefusalText,
  type Notice,
  type NoticeKind,
  type NoticeRecovery,
} from "@ocw/contracts";
import { type notices, type Tx, tenantOf } from "@ocw/db";
import { automationRecovery } from "../automation";
import type { PermissionService } from "../organization";

type Row = typeof notices.$inferSelect;
export function isFailure(kind: NoticeKind) {
  return (
    kind === "automation.run_failed" ||
    kind === "automation.paused" ||
    kind === "automation.budget_hit" ||
    kind === "automation.model_refused"
  );
}
export function projectRecovery(
  row: Row,
  info?: NoticeRecovery,
): Pick<Notice, "title" | "body" | "link" | "recovery" | "agentId"> {
  if (!info) return { title: BACKGROUND_ATTENTION, body: null, link: null, recovery: null, agentId: null };
  const title =
    info.action.kind === "resume"
      ? "The connection is ready."
      : info.integration
        ? `${info.integration} needs attention.`
        : BACKGROUND_ATTENTION;
  const text =
    info.cause === "model_not_allowed"
      ? modelRefusalText(info.target)
      : {
          title: title.length <= 120 ? title : BACKGROUND_ATTENTION,
          body:
            info.action.kind === "resume"
              ? "Resume this work when you are ready."
              : FAILURE_SENTENCES[info.cause],
        };
  return { ...text, agentId: row.agentId, link: info.target, recovery: info };
}

/** A stored label, even from a legacy producer, is not permission to name a
 * resource. Resolve stable references as the current member in one batch. */
export async function resolveRecovery(tx: Tx, perms: PermissionService, rows: readonly Row[]) {
  const { userId } = tenantOf(tx);
  const refs = rows.flatMap((r) => {
    if (
      !isFailure(r.kind) ||
      !userId ||
      r.userId !== userId ||
      !r.agentId ||
      !r.linkRefId ||
      !(r.linkKind === "automation" || r.linkKind === "scheduled")
    )
      return [];
    if (r.sourceRefType === "automation" && r.sourceRefId !== r.linkRefId) return [];
    if (r.sourceRefType !== null && r.sourceRefType !== "automation" && r.sourceRefType !== "automation_run")
      return [];
    return [
      {
        key: r.id,
        kind: r.kind,
        agentId: r.agentId,
        automationId: r.linkRefId,
        runId: r.sourceRefType === "automation_run" ? r.sourceRefId : null,
      },
    ];
  });
  return automationRecovery(tx, perms, refs);
}
