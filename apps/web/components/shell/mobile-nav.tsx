"use client";

import type { MeResponse } from "@ocw/contracts";
import { Menu, Search } from "lucide-react";
import { usePathname } from "next/navigation";
import { useRef } from "react";
import { useSearchPalette } from "@/components/search/search-palette";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useToastClearance } from "@/hooks/use-toast-clearance";
import { countLabel } from "@/lib/approval-queries";
import { RailContent } from "./app-rail";
import { activeItem, isVisible, type NavItem } from "./nav";
import { countedName, useNavCount } from "./nav-list";
import { PinnedChatButton } from "./right-dock";
import { UserMenu } from "./user-menu";
import { OrgAvatar } from "./workspace-switcher";

/** Matches the drawer's popup, where the rail and the page's section sidebar (portalled into it) live. */
export const MOBILE_NAV_SELECTOR = "[data-mobile-nav]";

export function MobileTopBar({
  me,
  open,
  onOpenChange,
  onSlot,
  onBarSlot,
}: {
  me: MeResponse;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Receives the drawer element where pages portal their SectionSidebar. */
  onSlot: (el: HTMLElement | null) => void;
  /** Receives the element where a page may portal its own header (`mobileBarSlot`). */
  onBarSlot: (el: HTMLElement | null) => void;
}) {
  // A notification under the pointer can stay open while a session waits for approval.
  const header = useRef<HTMLElement>(null);
  useToastClearance(header, "top");
  const pathname = usePathname();
  // The title names the section only when its entry shows for this member (07.23: Agent hides with no agents allowed).
  const active = activeItem(pathname);
  const section = active && isVisible(active, me) ? active : undefined;
  const close = () => onOpenChange(false);
  const palette = useSearchPalette();

  return (
    <header
      ref={header}
      className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-2 border-b bg-background/85 px-2 backdrop-blur-md has-[[data-page-bar]:not(:empty)]:h-12 has-[[data-page-bar]:not(:empty)]:gap-0.5 has-[[data-page-bar]:not(:empty)]:px-1"
    >
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetTrigger
          data-testid="mobile-nav-trigger"
          aria-label="Open navigation"
          className="inline-flex size-11 items-center justify-center rounded-lg text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <Menu className="size-5" />
        </SheetTrigger>
        <SheetContent
          side="left"
          showClose={false}
          className="max-w-[92vw] bg-sidebar p-0"
          data-mobile-nav=""
        >
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <RailContent me={me} onNavigate={close}>
            <div
              ref={onSlot}
              className="flex flex-auto shrink-0 flex-col border-sidebar-border border-t bg-background/60 empty:hidden"
            />
          </RailContent>
        </SheetContent>
      </Sheet>

      {/* While a page fills this, the workspace's own title, Search and account give it their room. */}
      <div ref={onBarSlot} data-page-bar="" className="peer/bar flex min-w-0 flex-1 empty:hidden" />
      <div className="flex min-w-0 flex-1 items-center gap-2 peer-[:not(:empty)]/bar:hidden">
        <OrgAvatar name={me.organization.name} className="size-7 rounded-md text-xs" />
        {section?.badge ? (
          <CountedTitle item={section} />
        ) : (
          <span data-testid="mobile-topbar-title" className="truncate font-semibold text-[15px]">
            {section?.label ?? me.organization.name}
          </span>
        )}
      </div>

      {/* 07.23-30 (§ 7.8): with a chat pinned to the right, the button that opens it as a full-screen sheet. */}
      <PinnedChatButton />
      <button
        type="button"
        data-testid="open-search"
        aria-label="Search"
        onClick={() => palette.open()}
        className="peer-[:not(:empty)]/bar:hidden inline-flex size-11 items-center justify-center rounded-lg text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        <Search className="size-5" />
      </button>
      <div className="flex shrink-0 peer-[:not(:empty)]/bar:hidden">
        <UserMenu me={me} compact />
      </div>
    </header>
  );
}

/**
 * The section title of a counted section (Approvals, Memory) with its live count, as on the rail: "☰ Approvals ②"
 * (07.5 UI-SPEC, phone inbox; WINDOWS #223). Screen readers hear "Approvals, 2 to review"; the visual count is hidden
 * from them.
 */
function CountedTitle({ item }: { item: NavItem }) {
  const count = useNavCount(item);
  if (count === 0) {
    return (
      <span data-testid="mobile-topbar-title" className="truncate font-semibold text-[15px]">
        {item.label}
      </span>
    );
  }
  return (
    <span data-testid="mobile-topbar-title" className="flex min-w-0 items-center gap-2">
      <span aria-hidden className="truncate font-semibold text-[15px]">
        {item.label}
      </span>
      <span className="sr-only">{countedName(item, count)}</span>
      <Badge
        variant="brand"
        aria-hidden
        data-testid="mobile-topbar-count"
        className="h-5 min-w-5 shrink-0 rounded-full px-1.5 tabular-nums"
      >
        {countLabel(count)}
      </Badge>
    </span>
  );
}
