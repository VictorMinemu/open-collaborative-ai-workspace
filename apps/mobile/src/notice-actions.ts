import { Id } from "../../../packages/contracts/src/common";
import { Notice, NoticeStateUpdate } from "../../../packages/contracts/src/notices";
import { MobileError, type Request } from "./identity";

function asNotice(input: unknown, id: string) {
  const result = Notice.safeParse(input);
  if (!result.success || id !== result.data.id) throw new MobileError("invalid");
  return result.data;
}
export async function readNotice(request: Request, id: string) {
  if (!Id.safeParse(id).success) throw new MobileError("invalid");
  return asNotice(await request("GET", "/me/notices/" + id), id);
}
export async function changeNotice(request: Request, seen: Notice, change: NoticeStateUpdate) {
  const input = NoticeStateUpdate.safeParse(change);
  if (!input.success) throw new MobileError("invalid");
  const current = await readNotice(request, seen.id);
  if (JSON.stringify(current) !== JSON.stringify(asNotice(seen, seen.id))) throw new MobileError("changed");
  const result = asNotice(await request("PATCH", "/me/notices/" + seen.id, input.data), seen.id);
  const checked = await readNotice(request, seen.id);
  if (
    result.state !== input.data.state ||
    checked.state !== result.state ||
    checked.snoozedUntil !== result.snoozedUntil
  )
    throw new MobileError("changed");
  return checked;
}

// Only a current owner projection can supply a destination. Never consume a pushed route or raw link.
export async function noticeDestination(request: Request, seen: Notice) {
  const current = await readNotice(request, seen.id);
  if (JSON.stringify(current) !== JSON.stringify(asNotice(seen, seen.id))) return null;
  if (current.recovery !== undefined) return current.recovery ? "/agent/notices" : null;
  const ref = current.link;
  if (!ref) return null;
  switch (ref.kind) {
    case "meeting":
      return `/agent/meetings/${ref.occurrenceId}?notice=${current.id}`;
    case "usage":
      return "/agent/usage";
    case "automation":
      return "/bots/automations?edit=" + ref.automationId;
    case "approval":
      return "/approvals/" + ref.approvalId;
    case "work_approval":
      return "/work-zone/" + ref.sessionId;
    case "work_session":
      return `/work-zone/${ref.sessionId}?convert=1`;
    case "account_pool":
      return "/settings/account-pool";
    case "advanced_connections":
      return "/settings/mcp-servers#advanced";
    case "connector":
      return "/settings/connections?connector=" + ref.serverId;
    case "connector_proposal":
      return current.kind === "connector.proposed"
        ? "/settings/mcp-servers?tab=proposals&proposal=" + ref.proposalId
        : "/settings/connections?proposals=1";
    case "skill":
      return "/skills/" + ref.skillId + (current.kind === "skill.review_decided" ? "?tab=versions" : "");
    case "skill_review":
      return "/agent/approvals?review=" + ref.reviewId;
    case "device_requests":
      return "/settings/devices";
    case "scheduled":
      return `/agent/${ref.agentId}/scheduled`;
    case "follow_up":
      return `/agent/${ref.agentId}/follow-ups/${ref.id}`;
    case "messaging_thread":
      return "/messaging?thread=" + ref.threadId;
    case "messaging_queue":
      return "/messaging";
    // The web owner resolves any required conversation or recovery scope.
    default:
      return "/agent/notices";
  }
}
