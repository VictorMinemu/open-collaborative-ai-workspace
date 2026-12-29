"use client";

import type { SharedFileRef } from "@ocw/contracts";
import { createContext, useContext } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { useMediaQuery } from "@/hooks/use-media-query";
import { DEFAULT_DOCK_PREFS, type DockPrefs, parseDockPrefs } from "@/lib/right-dock";

interface ShellPrefs {
  railCollapsed: boolean;
  narrowRailExpanded: boolean;
  toolsCollapsed: boolean;
  toggleTools: () => void;
  toggleRail: (narrow?: boolean) => void;
  /** The right dock (07.23 D-06, UI-SPEC § 7.5): its item, width and collapse, per browser. */
  dock: DockPrefs;
  /** Replaces the dock prefs; returning the same object changes nothing. */
  setDock: (next: (prev: DockPrefs) => DockPrefs) => void;
}

/** The viewport the stored dock width is clamped to (the widest push layout during a server render). */
function viewportWidth(): number {
  return typeof window === "undefined" ? 1440 : window.innerWidth;
}

/**
 * What a reload restores: the stored values over the defaults, each checked (storage is untrusted, T-07.23-30-03). The
 * dock goes through `parseDockPrefs` (unknown kinds dropped, widths clamped), so a corrupt value is the default.
 */
export function mergeShellPrefs(persisted: unknown, current: ShellPrefs): ShellPrefs {
  const stored =
    typeof persisted === "object" && persisted !== null && !Array.isArray(persisted) ? persisted : {};
  const { railCollapsed, narrowRailExpanded, toolsCollapsed, dock } = stored as Partial<
    Record<keyof ShellPrefs, unknown>
  >;
  return {
    ...current,
    toolsCollapsed: typeof toolsCollapsed === "boolean" ? toolsCollapsed : current.toolsCollapsed,
    railCollapsed: typeof railCollapsed === "boolean" ? railCollapsed : current.railCollapsed,
    narrowRailExpanded:
      typeof narrowRailExpanded === "boolean" ? narrowRailExpanded : current.narrowRailExpanded,
    dock: parseDockPrefs(dock, viewportWidth()),
  };
}

export function pinSharedFile(target: SharedFileRef) {
  useShellPrefs
    .getState()
    .setDock((p) => ({ ...p, item: { kind: "shared", target }, collapsed: false, autoCollapsed: false }));
}

/** UI preferences persisted per browser. */
export const useShellPrefs = create<ShellPrefs>()(
  persist(
    (set) => ({
      railCollapsed: false,
      narrowRailExpanded: false,
      toolsCollapsed: false,
      toggleTools: () => set((s) => ({ toolsCollapsed: !s.toolsCollapsed })),
      toggleRail: (narrow = false) =>
        set((s) =>
          narrow ? { narrowRailExpanded: !s.narrowRailExpanded } : { railCollapsed: !s.railCollapsed },
        ),
      dock: { ...DEFAULT_DOCK_PREFS },
      setDock: (next) =>
        set((s) => {
          const dock = next(s.dock);
          return dock === s.dock ? s : { dock };
        }),
    }),
    {
      name: "ocw.shell",
      storage: createJSONStorage(() => localStorage),
      // A Shared pointer belongs only to this open viewer.
      partialize: (s) => ({
        railCollapsed: s.railCollapsed,
        narrowRailExpanded: s.narrowRailExpanded,
        toolsCollapsed: s.toolsCollapsed,
        dock: s.dock.item?.kind === "shared" ? { ...s.dock, item: null } : s.dock,
      }),
      merge: mergeShellPrefs,
    },
  ),
);

/** Keep a narrow window's choice independent of the full desktop layout. */
export function useRailLayout() {
  const narrow = useMediaQuery("(max-width: 1023px)");
  const collapsed = useShellPrefs((s) => (narrow ? !s.narrowRailExpanded : s.railCollapsed));
  const toggleRail = useShellPrefs((s) => s.toggleRail);
  return { collapsed, toggle: () => toggleRail(narrow) };
}

export interface ShellContextValue {
  isDesktop: boolean;
  /** Element inside the mobile drawer where the current page's SectionSidebar is portalled. */
  mobileSectionSlot: HTMLElement | null;
  /**
   * Element inside the phone's top bar. A page that portals its own header here replaces the section title, Search and
   * the account button (all of them stay in the drawer or one page back), so the phone shows one bar, not two.
   */
  mobileBarSlot: HTMLElement | null;
  closeMobileNav: () => void;
  /** Opens the phone's nav drawer (the guided tour's drawer steps, phase 35 D-08); a no-op from 768 px. */
  openMobileNav: () => void;
}

export const ShellContext = createContext<ShellContextValue>({
  isDesktop: true,
  mobileSectionSlot: null,
  mobileBarSlot: null,
  closeMobileNav: () => {},
  openMobileNav: () => {},
});

export function useShell(): ShellContextValue {
  return useContext(ShellContext);
}
