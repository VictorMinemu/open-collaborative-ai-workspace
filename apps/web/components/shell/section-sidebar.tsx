"use client";

import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { useShell } from "./shell-context";

/**
 * A page's secondary sidebar (channel list, session list, settings sections…).
 * Desktop: a column next to the rail. Mobile: portalled into the navigation drawer under the main nav.
 *
 *   <SectionSidebar title="Channels" actions={<Button size="icon-xs">…</Button>}>…</SectionSidebar>
 *   <div className="flex min-w-0 flex-1 flex-col">…page content…</div>
 */
export function SectionSidebar({
  title,
  actions,
  toolbar,
  children,
  className,
}: {
  title: ReactNode;
  actions?: ReactNode;
  toolbar?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const { isDesktop, mobileSectionSlot } = useShell();

  const body = (
    <>
      <div className="flex min-h-14 shrink-0 items-center justify-between gap-2 px-4 md:min-h-16">
        <h2 className="truncate font-semibold text-base tracking-tight">{title}</h2>
        {actions ? <div className="flex items-center gap-1">{actions}</div> : null}
      </div>
      {toolbar}
      {/* `relative` keeps the rows' absolutely positioned `sr-only` text inside this scroller. */}
      <div className="scrollbar-thin relative scroll-py-3 px-2 pb-3 md:min-h-0 md:flex-1 md:overflow-y-auto md:overscroll-contain">
        {children}
      </div>
    </>
  );

  if (!isDesktop) {
    return mobileSectionSlot ? createPortal(body, mobileSectionSlot) : null;
  }

  return (
    <aside
      data-testid="section-sidebar"
      className={cn("flex w-64 shrink-0 flex-col border-r bg-sidebar/50 dark:bg-sidebar/40", className)}
    >
      {body}
    </aside>
  );
}

/** A row in a SectionSidebar (link or button). */
export function sectionItemClass(active: boolean): string {
  return cn(
    "flex min-h-9 max-lg:min-h-11 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-[13.5px] outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40",
    active
      ? "bg-brand-soft/80 font-medium text-brand-soft-foreground"
      : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
  );
}
