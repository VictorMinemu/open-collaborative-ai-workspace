"use client";

import type { MeResponse } from "@ocw/contracts";
import { PanelLeftClose, PanelLeftOpen, Search } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ClockControl } from "@/components/hr/clock-control";
import { useSearchPalette } from "@/components/search/search-palette";
import { SheetCloseButton } from "@/components/ui/sheet";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { NavList } from "./nav-list";
import { useRailLayout } from "./shell-context";
import { UserMenu } from "./user-menu";
import { WorkspaceSwitcher } from "./workspace-switcher";

/** Rail body, shared by the desktop rail and the mobile drawer. */
export function RailContent({
  me,
  collapsed = false,
  onNavigate,
  onToggle,
  children,
}: {
  me: MeResponse;
  collapsed?: boolean;
  onNavigate?: () => void;
  onToggle?: () => void;
  /** Extra content under the main nav (the mobile drawer puts the section sidebar here). */
  children?: ReactNode;
}) {
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {/* Phase 35 (D-08, UI-SPEC § 4.2): the drawer is modal and makes the page inert, so the guided tour renders its
      layer here, inside the drawer, for its drawer steps. Empty (and hidden) whenever no tour step shows. */}
      {onNavigate ? (
        <div
          data-tour-slot=""
          className="pointer-events-none absolute inset-0 z-20 overflow-hidden empty:hidden *:pointer-events-auto"
        />
      ) : null}
      <div className={cn("flex shrink-0 items-center gap-1 px-2.5 py-2", collapsed && "flex-col px-2")}>
        <WorkspaceSwitcher me={me} collapsed={collapsed} />
        {onNavigate ? <SheetCloseButton aria-label="Close navigation" className="static shrink-0" /> : null}
        {onToggle ? (
          <Tooltip content={toggleLabel} side="right">
            <button
              type="button"
              onClick={onToggle}
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring max-lg:size-11"
            >
              <ToggleIcon className="size-4" />
            </button>
          </Tooltip>
        ) : null}
      </div>
      {/* One scroll area lets a short drawer reach the whole section even with all modules enabled. */}
      <div className="scrollbar-thin flex min-h-0 flex-1 scroll-py-2 flex-col overflow-y-auto overscroll-contain pt-1">
        {onNavigate ? <ClockControl me={me} placement="sheet" /> : null}
        <div className={cn("grid shrink-0 grid-cols-1 gap-3 px-3 pb-3", (collapsed || onNavigate) && "px-2")}>
          {onNavigate ? null : <RailSearchButton collapsed={collapsed} />}
          <NavList me={me} collapsed={collapsed} onNavigate={onNavigate} />
        </div>
        {children}
      </div>
      <div
        className={cn(
          "grid shrink-0 grid-cols-1 gap-1 border-sidebar-border border-t px-3 py-2",
          collapsed && "px-2",
          onNavigate && "grid-cols-[1fr_auto] items-center gap-3",
        )}
      >
        <NavList me={me} collapsed={collapsed} secondary onNavigate={onNavigate} />
        {/* 07.20 (D-02): the clock sits just above the user name in the desktop rail. */}
        {onNavigate ? null : <ClockControl me={me} placement={collapsed ? "collapsed" : "rail"} />}
        <UserMenu me={me} collapsed={collapsed || !!onNavigate} />
      </div>
    </div>
  );
}

/** Opens the ⌘K palette from the desktop rail (the mobile top bar has its own button). */
function RailSearchButton({ collapsed }: { collapsed: boolean }) {
  const palette = useSearchPalette();
  const [shortcut, setShortcut] = useState("Ctrl+K");
  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) setShortcut("⌘K");
  }, []);
  return (
    <Tooltip content={`Search ${shortcut}`} side="right">
      <button
        type="button"
        data-testid="open-search"
        aria-label="Search"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={() => palette.open()}
        className={cn(
          "flex h-9 items-center gap-2.5 rounded-lg bg-sidebar-accent/50 max-lg:h-11 px-2.5 text-[13px] text-muted-foreground outline-none motion-safe:transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring dark:bg-background/50",
          collapsed && "justify-center bg-transparent px-0 dark:bg-transparent",
        )}
      >
        <Search className="size-[17px] shrink-0" strokeWidth={1.9} />
        {collapsed ? null : (
          <>
            <span className="flex-1 truncate text-left">Search</span>
            <kbd aria-hidden className="font-sans text-xs tabular-nums">
              {shortcut}
            </kbd>
          </>
        )}
      </button>
    </Tooltip>
  );
}

export function AppRail({ me }: { me: MeResponse }) {
  const { collapsed, toggle } = useRailLayout();
  return (
    <aside
      aria-label="Workspace navigation"
      className={cn(
        "flex h-app shrink-0 flex-col border-sidebar-border border-r bg-sidebar motion-safe:transition-[width] motion-safe:duration-200 motion-safe:ease-out",
        collapsed ? "w-[60px]" : "w-60",
      )}
    >
      <RailContent me={me} collapsed={collapsed} onToggle={toggle} />
    </aside>
  );
}
