"use client";

import { ChevronLeft, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode, Ref } from "react";
import { ConversationBadge } from "@/components/chat/conversation-badge";

/**
 * The frame of the Agent section's own pages (07.24 UI-SPEC § 2.1): Approvals, Notices, Scheduled, 07.25's Files and
 * 07.26's Import. One
 * `h-14 border-b` band (it lines up with the list column's header, so the two read as one top bar) with the page's icon
 * tile, its `<h1>` and count, and the page's actions at the right; below 768 a 44 × 44 back link first when the page has
 * somewhere to go back to (`backHref`, named "All chats" unless `backLabel` names the Files page's parent level). Optional
 * tabs under the band, then the scroller with the centred content column; with `layout="panes"` (07.25 R3, the Files
 * page) the children fill the rest of the column instead, inside an `@container/files` the page lays its panes out by,
 * and own their scrolling. `band={false}` leaves the band to the page (a file opened full screen on a phone has the
 * viewer's own header).
 *
 * The count pill is decorative (`aria-hidden`): the heading's accessible text carries it as ", 3 waiting for you". Each
 * page has exactly one polite live region, `status`, for what changes while the person looks ("Decided: …", "New: …").
 */
export function AgentPagePane({
  page,
  icon: Icon,
  title,
  agentName,
  count = 0,
  countWords,
  backHref,
  actions,
  tabs,
  status,
  scrollerRef,
  layout = "column",
  backLabel = "All chats",
  band = true,
  children,
}: {
  page:
    | "meetings"
    | "usage"
    | "approvals"
    | "notices"
    | "scheduled"
    | "files"
    | "import"
    | "follow-ups"
    | "missions"
    | "pulse"
    | "whatsapp";
  agentName?: string;
  icon: LucideIcon;
  title: string;
  count?: number;
  countWords?: string;
  /** The list this page came from (phones); null where there is none (no personal agent) or on a wide screen. */
  backHref: string | null;
  actions?: ReactNode;
  tabs?: ReactNode;
  /** The live region's text (empty when there is nothing to announce). */
  status: string;
  /** The scroller, for a page that reacts to how far down the person is (Notices' new-notices pill). */
  scrollerRef?: Ref<HTMLDivElement>;
  /** `column`: the centred, scrolled content column; `panes`: the children fill the column as an `@container/files`. */
  layout?: "column" | "panes";
  /** The back link's accessible name (the Files page's phone levels: "Back to Memory"). */
  backLabel?: string;
  /** Draws the band (the Files page's full-screen phone file has the viewer's own header instead). */
  band?: boolean;
  children: ReactNode;
}) {
  return (
    <section data-testid="agent-page" data-page={page} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {band ? (
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b px-2 pt-[env(safe-area-inset-top)] sm:px-4 max-md:py-1">
          {backHref ? (
            <Link
              href={backHref}
              aria-label={backLabel}
              data-testid="agent-page-back"
              className="-ml-1 inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
            >
              <ChevronLeft className="size-5" />
            </Link>
          ) : null}
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
            <Icon className="size-4 text-muted-foreground" />
          </span>
          <h1
            tabIndex={-1}
            className="flex min-w-0 items-center gap-2 font-semibold text-[15px] tracking-tight"
          >
            <span className="grid min-w-0">
              <span className="truncate">{title}</span>
              {agentName ? (
                <span className="truncate font-normal text-muted-foreground text-xs">{agentName}</span>
              ) : null}
            </span>
            {count > 0 ? (
              <>
                <span className="sr-only">{countWords ? `, ${count} ${countWords}` : `, ${count}`}</span>
                <span aria-hidden className="flex shrink-0">
                  <ConversationBadge level="all" muted={false} unreadCount={count} mentionCount={0} />
                </span>
              </>
            ) : null}
          </h1>
          {actions ? <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div> : null}
        </header>
      ) : null}
      {tabs ? (
        <div className="flex min-h-11 min-w-0 shrink-0 items-center overflow-x-auto px-4 sm:px-6">{tabs}</div>
      ) : null}
      <p role="status" aria-live="polite" data-testid="agent-page-status" className="sr-only">
        {status}
      </p>
      {layout === "panes" ? (
        <div ref={scrollerRef} className="@container/files flex min-h-0 min-w-0 flex-1 flex-col">
          {children}
        </div>
      ) : (
        <div
          ref={scrollerRef}
          className="scrollbar-thin min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]"
        >
          <div className="mx-auto w-full max-w-3xl px-4 py-4 sm:px-6">{children}</div>
        </div>
      )}
    </section>
  );
}
