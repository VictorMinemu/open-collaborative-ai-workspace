"use client";

import type { WorkSession } from "@ocw/contracts";
import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { relativeTime, shortAge } from "@/lib/utils";
import { OnlineDot, RuntimeLogo, STATUS, StatusChip } from "../meta";
import { rowAssignHint } from "../session-actions/model";
import { SessionRowActions } from "../session-actions/row-actions";
import { VisibilityMarker, VisibilitySrSuffix } from "../visibility/visibility-marker";

export const ROW_COPY = {
  server: "Server",
  serverHint: "Runs on a server",
  open: "Open",
} as const;

export type RowAction = "open" | "rename" | "assign";

/**
 * What a row's menu offers (D-04, D-06). A UI hint only, from fields of the list row (the DTO carries no device owner
 * and none is inferred): it hides what cannot apply; the dialogs show the API's decision (the assign preview's
 * `allowed`/`reason`, a refused rename), and the API refuses the write anyway (T-07.13.1.1-07-02).
 * - archived: Open only;
 * - Rename only when the row's per-viewer `canRename` (the API's `work_session.configure` decision) says so (WR-03);
 * - the viewer's own session (the session's owner, never the device's): no Assign and no reason;
 * - bot-started: the sponsor keeps it (the API checks this first);
 * - not on a server (`desktop`, or a host the device never reported): the server sentence;
 * - otherwise Assign to me.
 */
export function rowActions(
  session: Pick<WorkSession, "createdBy" | "deviceHostKind" | "startedByAgent" | "status" | "canRename">,
  viewerId: string | null,
): { actions: RowAction[]; reason: string | null } {
  if (session.status === "archived") return { actions: ["open"], reason: null };
  const base: RowAction[] = session.canRename === true ? ["open", "rename"] : ["open"];
  // The assign part is the shared session menu's hint (07.13.1.1.2-04 moved it there unchanged).
  const assign = rowAssignHint(session, viewerId);
  if (assign.kind === "item") return { actions: [...base, "assign"], reason: null };
  return { actions: base, reason: assign.kind === "reason" ? assign.text : null };
}

/** The people row's own first item (D-01): Open, a link; the shared session items follow it after a separator. */
function OpenItem({ sessionId }: { sessionId: string }) {
  return (
    <DropdownMenuItem
      data-testid="people-row-open"
      className="max-md:min-h-11"
      render={<Link href={`/work-zone/${sessionId}`} />}
    >
      <ArrowUpRight /> {ROW_COPY.open}
    </DropdownMenuItem>
  );
}

/** The row's always-shown ⋯ (07.13.1.1 look): 36 px, 44 px on phones, outside the link. */
const MENU_BUTTON = (
  <Button
    size="icon-sm"
    variant="ghost"
    className="mr-1.5 size-9 shrink-0 text-muted-foreground hover:text-foreground max-md:size-11 sm:mr-2"
  />
);

/** The status on a phone: the chip's icon and colour without its label (the label is the accessible name). */
function PhoneStatus({ status }: { status: WorkSession["status"] }) {
  const s = STATUS[status];
  if (!s) return null;
  const Icon = s.icon;
  return (
    <span
      role="img"
      aria-label={s.label}
      data-testid="people-row-status-phone"
      className={`inline-flex size-7 shrink-0 items-center justify-center rounded-full sm:hidden ${s.tone}`}
    >
      <Icon aria-hidden className={s.spin ? "size-3.5 animate-spin [animation-duration:2s]" : "size-3.5"} />
    </span>
  );
}

/**
 * One session in the people view (D-01): the `RecentSessionRow` look (runtime logo, title with its visibility marker,
 * project · online dot · device · last activity, the status chip from `sm` up), as a card holding the session link.
 * Names and titles are plain text through React.
 *
 * The row's menu (07.13.1.1.2-05, D-05) is the shared session menu with Open first: Open, then Rename…, Assign to me…
 * or its reason, Settle / Move back to active and Archive session, each only when the row's per-viewer fields allow it
 * (the API decides again). The ⋯ stays outside the link (a button inside a link is invalid markup and steals its
 * clicks); a right-click on the card's link area opens the same items at the pointer; Shift+F10 on the link opens the ⋯.
 */
export function PeopleRow({
  session: s,
  viewerId,
  now,
}: {
  session: WorkSession;
  viewerId: string | null;
  /** The clock the shared menu's Settle rule reads (a session idle over 24 h already sits in Settled). */
  now: number;
}) {
  const title = (
    <span className="truncate font-medium text-sm" title={s.title}>
      {s.title}
    </span>
  );
  return (
    <li
      data-testid="people-row"
      data-session={s.id}
      className="flex min-w-0 items-center rounded-xl border bg-card shadow-xs transition-colors focus-within:border-foreground/15 hover:border-foreground/15 hover:bg-accent/30"
    >
      <SessionRowActions
        session={s}
        viewerId={viewerId}
        now={now}
        testId="people-row-actions"
        className="flex min-w-0 flex-1 items-center"
        triggerClassName="flex min-w-0 flex-1"
        lead={<OpenItem sessionId={s.id} />}
        trigger={MENU_BUTTON}
      >
        <Link
          href={`/work-zone/${s.id}`}
          className="flex min-h-16 min-w-0 flex-1 items-center gap-3 rounded-xl py-3 pr-2 pl-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset sm:pl-4"
        >
          <RuntimeLogo runtime={s.runtime} className="size-8 rounded-lg" />
          <span className="grid min-w-0 flex-1 gap-0.5">
            {/* Below 640 px the short age ends the title line, so the meta line keeps room for the names. */}
            <span className="flex min-w-0 items-center gap-1.5">
              {title}
              {s.visibility?.differsFromDefault ? (
                <>
                  <VisibilityMarker session={s} viewerId={viewerId} />
                  <VisibilitySrSuffix session={s} viewerId={viewerId} />
                </>
              ) : null}
              <span
                aria-hidden
                className="ml-auto shrink-0 whitespace-nowrap pl-1 text-muted-foreground text-xs tabular-nums sm:hidden"
              >
                {shortAge(s.updatedAt)}
              </span>
            </span>
            {/* The names truncate; the Server marker and the time never do. */}
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
              <span className="min-w-0 max-w-[45%] shrink-0 truncate" title={s.projectName}>
                {s.projectName}
              </span>
              <span aria-hidden>·</span>
              <OnlineDot online={s.deviceOnline} className="size-1.5 shrink-0" />
              <span className="min-w-0 truncate" title={s.deviceName}>
                {s.deviceName}
              </span>
              {s.deviceHostKind === "service" ? (
                <Badge
                  variant="outline"
                  data-testid="server-marker"
                  title={ROW_COPY.serverHint}
                  className="px-1 text-[11px]"
                >
                  {ROW_COPY.server}
                </Badge>
              ) : null}
              <span aria-hidden className="max-sm:hidden">
                ·
              </span>
              {/* On phones this stays for screen readers; the short age above is what shows. */}
              <span data-testid="people-row-time" className="shrink-0 whitespace-nowrap max-sm:sr-only">
                {relativeTime(s.updatedAt)}
              </span>
            </span>
          </span>
          <PhoneStatus status={s.status} />
          <StatusChip status={s.status} className="hidden sm:inline-flex" />
        </Link>
      </SessionRowActions>
    </li>
  );
}
