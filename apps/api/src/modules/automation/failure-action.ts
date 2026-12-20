import {
  BackgroundFailureCause,
  type NoticeRecovery,
  type RecoveryAction,
  type RecoveryTarget,
} from "@ocw/contracts";

export function classifyFailure(reason: unknown): BackgroundFailureCause {
  switch (reason) {
    case "runs_per_day":
    case "hourly_cap":
    case "agent_daily_limit":
      return "budget_exhausted";
    case "no_reply":
      return "timed_out";
    case "board_not_readable":
    case "target_not_postable":
    case "agent_not_member":
    case "bot_not_readable":
    case "run_as_not_allowed":
      return "source_unavailable";
    case "agent_disabled":
      return "delivery_failed";
    default: {
      const known = BackgroundFailureCause.safeParse(reason);
      return known.success ? known.data : "outcome_unknown";
    }
  }
}

/** Only checked destinations enter this function. No provider message or account ID is accepted. */
export function failureAction(
  cause: BackgroundFailureCause,
  facts: {
    target?: RecoveryTarget;
    connection?: { kind: "member" | "manager"; serverId: string; label?: string };
    work?: string;
    resetAt?: string;
    canResume?: boolean;
  },
): NoticeRecovery | null {
  const { target, connection } = facts;
  if (!target) return null;
  let action: RecoveryAction;
  switch (cause) {
    case "connection_lost":
      if (connection?.kind !== "member") return null;
      action = { kind: "reconnect", serverId: connection.serverId };
      break;
    case "managed_connection_lost":
      if (connection?.kind !== "manager") return null;
      action = { kind: "manage_connection", serverId: connection.serverId };
      break;
    case "model_not_allowed":
      action = { kind: "choose_model" };
      break;
    case "source_unavailable":
      action = { kind: "review_source" };
      break;
    case "budget_exhausted":
      action = { kind: "check_limit", resetAt: facts.resetAt ?? null };
      break;
    case "delivery_failed":
    case "outcome_unknown":
    case "timed_out":
      action = { kind: "history" };
      break;
  }
  if (facts.canResume && (action.kind === "reconnect" || action.kind === "manage_connection"))
    action = { kind: "resume" };
  return { cause, target, action, work: facts.work ?? null, integration: connection?.label ?? null };
}
