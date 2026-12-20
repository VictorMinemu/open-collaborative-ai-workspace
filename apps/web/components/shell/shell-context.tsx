"use client";

import type { SharedFileRef } from "@ocw/contracts";
import { createContext, useContext } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { DEFAULT_DOCK_PREFS, type DockPrefs, parseDockPrefs } from "@/lib/right-dock";

interface ShellPrefs {
  railCollapsed: boolean;
  toggleRail: () => void;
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
  const { railCollapsed, dock } = stored as { railCollapsed?: unknown; dock?: unknown };
  return {
    ...current,
    railCollapsed: typeof railCollapsed === "boolean" ? railCollapsed : current.railCollapsed,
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
      toggleRail: () => set((s) => ({ railCollapsed: !s.railCollapsed })),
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
        dock: s.dock.item?.kind === "shared" ? { ...s.dock, item: null } : s.dock,
      }),
      merge: mergeShellPrefs,
    },
  ),
);

export interface ShellContextValue {
  isDesktop: boolean;
  /** Element inside the mobile drawer where the current page's SectionSidebar is portalled. */
  mobileSectionSlot: HTMLElement | null;
  closeMobileNav: () => void;
}

export const ShellContext = createContext<ShellContextValue>({
  isDesktop: true,
  mobileSectionSlot: null,
  closeMobileNav: () => {},
});

export function useShell(): ShellContextValue {
  return useContext(ShellContext);
}
