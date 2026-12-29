"use client";

import type { MeResponse } from "@ocw/contracts";
import { usePathname } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NoticeToasts } from "@/components/agent/notices/notice-toasts";
import { LiveViewProvider } from "@/components/browser/live-view-provider";
import { AskMyAgentProvider } from "@/components/chat/ask-my-agent";
import { FileViewerHost } from "@/components/files/file-viewer-host";
import { OsNotifier } from "@/components/notifications/os-notifier";
import { SearchPalette, SearchPaletteProvider, useSearchPalette } from "@/components/search/search-palette";
import { TourLayer, tourHoldsDrawer } from "@/components/tour/tour";
import { useIsDesktop } from "@/hooks/use-media-query";
import { useClock } from "@/lib/clock";
import { useEnsureTimeZone } from "@/lib/time-zone";
import { AppRail } from "./app-rail";
import { MOBILE_NAV_SELECTOR, MobileTopBar } from "./mobile-nav";
import { immersiveRoute } from "./nav";
import { PoolAlertBanner } from "./pool-alert-banner";
import { RightDock, RightDockProvider } from "./right-dock";
import { ShellContext, type ShellContextValue } from "./shell-context";
import { WorkProjectNotices } from "./work-project-notices";

/**
 * Workspace chrome: rail (desktop) or top bar + drawer (mobile), and a flex main area that pages fill.
 * Pages render `<SectionSidebar>` (optional) followed by their content. `OsNotifier` runs once here, on every page
 * (OS notifications, title count and the desktop badge, CHAT-10); `NoticeToasts` beside it toasts each new notice once
 * (07.24 D-08). `PoolAlertBanner` sits above every page for admins while a pool account needs them (07.13.1.1.1, D-08).
 * `WorkProjectNotices` tells a lead, by toast, when someone creates a project in a unit they lead (07.22 D-01).
 * `RightDock` keeps a pinned agent chat beside every page (07.23 D-06): a flex sibling of the page column from 1280 px,
 * an overlay of the shell's right edge below, a sheet on phones.
 */
export function AppShell({ me, children }: { me: MeResponse; children: ReactNode }) {
  const isDesktop = useIsDesktop();
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const navigatedFromDrawer = useRef(false);
  // Phase 35 (D-01, UI-SPEC § 1.1): the onboarding stage is immersive. Below 768 px it draws the only top bar (no
  // MobileTopBar); at every width the right dock is hidden; from 768 px the rail stays.
  const immersive = immersiveRoute(pathname);
  // 07.24 D-18: a person without a stored zone gets the browser's, once per session, silently.
  useEnsureTimeZone(me);
  // ADR-0163: what stays on screen beside Settings (sidebar, dock) follows the clock the person just chose.
  useClock();

  // The drawer closes after a navigation the person starts while it is open: an item in it (e.g. picking a channel
  // from the section sidebar) or back/forward. Not after one they did not start: /chat redirects to the default
  // channel once the channel list loads, after the shell is interactive, and a drawer opened in that window used to
  // close by itself (07.2 gate, e2e/tests/mobile-drawer.spec.ts). Back/forward closes it at once: React renders a
  // transition started in `popstate` (Next's traversal) synchronously, before a later listener could flag it.
  useEffect(() => {
    if (!mobileOpen) return;
    navigatedFromDrawer.current = false;
    const fromDrawer = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(MOBILE_NAV_SELECTOR))
        navigatedFromDrawer.current = true;
    };
    const onHistory = () => setMobileOpen(false);
    document.addEventListener("click", fromDrawer, true);
    document.addEventListener("keydown", fromDrawer, true);
    window.addEventListener("popstate", onHistory);
    return () => {
      document.removeEventListener("click", fromDrawer, true);
      document.removeEventListener("keydown", fromDrawer, true);
      window.removeEventListener("popstate", onHistory);
    };
  }, [mobileOpen]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: run on route change only
  useEffect(() => {
    if (navigatedFromDrawer.current) setMobileOpen(false);
  }, [pathname]);

  const ctx = useMemo<ShellContextValue>(
    () => ({
      isDesktop,
      mobileSectionSlot: isDesktop ? null : slot,
      mobileBarSlot: isDesktop ? null : barSlot,
      closeMobileNav: () => setMobileOpen(false),
      openMobileNav: () => setMobileOpen(true),
    }),
    [isDesktop, slot, barSlot],
  );

  // Phase 35 (D-08): while a guided-tour step shows inside the drawer, the drawer's own close requests (a press on its
  // backdrop) are ignored; the tour closes it itself, through `closeMobileNav`, when it moves to the page or ends.
  const onMobileNavChange = useCallback((open: boolean) => {
    if (!open && tourHoldsDrawer()) return;
    setMobileOpen(open);
  }, []);

  return (
    <ShellContext.Provider value={ctx}>
      <SearchPaletteProvider>
        {/* 07.8-22: the live view of a bot's browser, one at a time, in a portal that survives in-app navigation. */}
        <LiveViewProvider>
          {/* 07.23-30: the right dock, beside the live view, so a pinned chat survives in-app navigation too. */}
          <RightDockProvider>
            <AskMyAgentProvider key={`${me.organization.id}:${me.user.id}`} viewerId={me.user.id}>
              <SearchHotkey />
              <OsNotifier />
              <NoticeToasts />
              <WorkProjectNotices />
              {/* Phase 35 (D-08, D-11): the guided tour's layer, idle until a tour starts. */}
              <TourLayer me={me} />
              {/* `relative`: absolutely positioned descendants (every `sr-only` text) resolve against the shell, which
              clips them, instead of the page, which they would make scrollable (07.1 gate). The overlay dock (768-1279)
              is positioned against it too. */}
              <div
                data-testid="app-shell"
                className="relative flex h-app w-full overflow-hidden bg-background"
              >
                {isDesktop ? <AppRail me={me} /> : null}
                <div className="flex min-w-0 flex-1 flex-col">
                  {isDesktop || immersive ? null : (
                    <MobileTopBar
                      me={me}
                      open={mobileOpen}
                      onOpenChange={onMobileNavChange}
                      onSlot={setSlot}
                      onBarSlot={setBarSlot}
                    />
                  )}
                  {/* 07.13.1.1.1 (D-08): admins only, while a pool account needs them; it takes its own row. */}
                  <PoolAlertBanner />
                  {/* 07.8-26: the phone live dock sets --live-dock-h, so the composer stays above it (UI-SPEC §1.5). */}
                  <main className="flex min-h-0 min-w-0 flex-1 pb-[var(--live-dock-h,0px)]">{children}</main>
                </div>
                {immersive ? null : <RightDock />}
              </div>
              <SearchPalette />
              {/* 07.25 D-42: the shared file viewer for chat files (the dialog, or the lightbox for an image). */}
              <FileViewerHost />
            </AskMyAgentProvider>
          </RightDockProvider>
        </LiveViewProvider>
      </SearchPaletteProvider>
    </ShellContext.Provider>
  );
}

/**
 * ⌘K (macOS) / Ctrl+K anywhere in the workspace toggles the search palette, even while typing in the composer:
 * the modifier makes it a command, never text. Plain keys are never captured.
 */
function SearchHotkey() {
  const palette = useSearchPalette();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.isComposing) return;
      e.preventDefault();
      palette.toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [palette]);
  return null;
}
