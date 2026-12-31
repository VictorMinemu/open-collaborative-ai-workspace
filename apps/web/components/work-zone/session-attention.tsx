import type { WorkSession } from "@ocw/contracts";
import { CircleAlert, FolderClock, Hand, Hourglass, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { hostAvailable, isParked, OfflineStatus, STATUS } from "./meta";

type Subject = Pick<WorkSession, "status" | "deviceOnline"> &
  Partial<Pick<WorkSession, "offlineSince" | "waiting" | "resuming">>;

/** What a person has to know or do about the session, beyond "it works" and "it is ready". */
export type SessionAttention = "failed" | "offline" | "folder" | "approval" | "paused" | "archived" | "ended";

/**
 * The one thing the session's header line says about its state. Working and ready say nothing there: the bar above the
 * composer (Stop, on a phone) already tells a running turn, and ready is the normal case.
 */
export function sessionAttention(
  session: Subject,
  { asked, folderInUse }: { asked: boolean; folderInUse: boolean },
): SessionAttention | null {
  if (session.status === "archived") return "archived";
  if (session.status === "failed") return "failed";
  if (session.status === "completed") return "ended";
  // Its computer is back and the session is on its way: its own line says so (`SessionWaiting`), and it is not offline.
  if (session.status === "provisioning" && session.deviceOnline && session.resuming) return null;
  if (!hostAvailable(session)) return "offline";
  if (folderInUse) return "folder";
  if (asked || session.status === "waiting_approval") return "approval";
  if (session.waiting && session.status === "idle") return "paused";
  return null;
}

type Look = { label: string; icon: LucideIcon; tone: string; text: string };
const WARNING = { tone: STATUS.waiting_approval.tone, text: "text-amber-800 dark:text-amber-300" };
const QUIET = { tone: STATUS.archived.tone, text: "text-muted-foreground" };
const LOOK: Record<Exclude<SessionAttention, "offline">, Look> = {
  failed: {
    label: STATUS.failed.label,
    icon: CircleAlert,
    tone: STATUS.failed.tone,
    text: "text-red-800 dark:text-red-300",
  },
  folder: { label: "Folder in use", icon: FolderClock, ...WARNING },
  approval: { label: STATUS.waiting_approval.label, icon: Hand, ...WARNING },
  paused: { label: "Paused", icon: Hourglass, ...WARNING },
  archived: { label: STATUS.archived.label, icon: STATUS.archived.icon, ...QUIET },
  ended: { label: STATUS.completed.label, icon: STATUS.completed.icon, ...QUIET },
};

/** The state in the header line: a pill on a wide screen (`plain` = the words alone, in a phone's second line). */
export function AttentionStatus({
  attention,
  session,
  plain = false,
}: {
  attention: SessionAttention | null;
  session: Subject;
  plain?: boolean;
}) {
  if (!attention) return null;
  const pill = "h-6 shrink-0 rounded-full px-2 font-medium";
  if (attention === "offline")
    return (
      <OfflineStatus
        // A device that dropped before the session was parked has no time to tell yet.
        status={isParked(session) ? session.status : "host_offline"}
        offlineSince={session.offlineSince}
        className={plain ? "font-medium" : cn(pill, STATUS.host_offline.tone)}
      />
    );
  const { label, icon: Icon, tone, text } = LOOK[attention];
  return (
    <span
      role="status"
      data-testid="session-status"
      data-status={session.status}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 text-xs",
        plain ? cn("font-medium", text) : cn(pill, tone),
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  );
}
