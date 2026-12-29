import {
  BACKGROUND_ATTENTION,
  FAILURE_SENTENCES,
  modelRefusalText,
  type Notice,
  NoticeRecovery,
  recoveryName,
} from "@ocw/contracts";
import { dateTimeText } from "./clock";

export function recoveryHref(input: unknown): string | null {
  const parsed = NoticeRecovery.safeParse(input);
  if (!parsed.success) return null;
  const { target, action } = parsed.data;
  if (action.kind === "reconnect") return `/settings/connections?connector=${action.serverId}`;
  if (action.kind === "manage_connection")
    return `/settings/mcp-servers?tab=servers&server=${action.serverId}`;
  switch (target.kind) {
    case "scheduled":
      return `/agent/${target.agentId}/scheduled?edit=${target.automationId}`;
    case "automation":
      return `/bots/automations?edit=${target.automationId}`;
    case "follow_up":
      return `/agent/${target.agentId}/follow-ups/${target.id}`;
  }
}
export function recoveryLabel({ action, integration }: NoticeRecovery): string {
  const name = recoveryName.safeParse(integration);
  switch (action.kind) {
    case "reconnect":
      return name.success ? `Reconnect ${name.data}` : "Reconnect";
    case "manage_connection":
      return "Open connection settings";
    case "choose_model":
      return "Choose a model";
    case "check_limit":
      return "Review limit";
    case "history":
      return "Check run history";
    case "review_source":
      return "Review source";
    case "resume":
      return "Resume";
  }
}
export function safeRecoveryRow(n: Notice, checking = false): Notice {
  if (n.recovery === undefined && !(checking && n.kind === "digest.daily")) return n;
  const visible = !checking && n.recovery && recoveryHref(n.recovery) ? n.recovery : null;
  const name = recoveryName.safeParse(visible?.work);
  return {
    ...n,
    title: name.success ? name.data : BACKGROUND_ATTENTION,
    body: null,
    agentId: null,
    link: null,
    recovery: visible,
  };
}
export function recoveryGuidance({ action, cause, target }: NoticeRecovery) {
  if (cause === "model_not_allowed" && (target.kind === "scheduled" || target.kind === "automation")) {
    const { title, body } = modelRefusalText(target);
    return body ? `${title} ${body}` : title;
  }
  if (action.kind === "resume") return "The connection is ready. Review the schedule before resuming.";
  if (action.kind === "manage_connection") return "The shared connection needs attention.";
  if (action.kind === "check_limit" && action.resetAt)
    return `The limit resets ${dateTimeText(new Date(action.resetAt))}.`;
  return FAILURE_SENTENCES[cause];
}

export async function openRecovery({
  shown,
  read,
  go,
  hide,
  current,
}: {
  shown: NoticeRecovery;
  read: () => Promise<NoticeRecovery>;
  go: (path: string) => void;
  hide: () => void;
  current: () => boolean;
}) {
  if (!current()) return;
  const value = await read().catch(() => null);
  if (!current()) return;
  const next = NoticeRecovery.safeParse(value),
    path = next.success ? recoveryHref(next.data) : null;
  if (
    !next.success ||
    !path ||
    path !== recoveryHref(shown) ||
    next.data.action.kind !== shown.action.kind ||
    next.data.cause !== shown.cause ||
    JSON.stringify(next.data.target) !== JSON.stringify(NoticeRecovery.parse(shown).target)
  ) {
    hide();
    return;
  }
  go(path);
}
