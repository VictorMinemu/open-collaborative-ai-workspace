"use client";

import { usePathname } from "next/navigation";
import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from "react";
import {
  clampDockWidth,
  type DockItem,
  type DockMode,
  dockAfterThreadPanel,
  dockMode,
  dockShownInMain,
} from "@/lib/right-dock";
import { type DockChrome, DockContent, type DockView } from "./dock-content";
import { useShellPrefs } from "./shell-context";

/**
 * The right dock (07.23 D-06, AGS-05; UI-SPEC § 7): one dock in the app shell that keeps a pinned item (an agent chat
 * now) open while the person moves around the app. It lives in `AppShell` beside `LiveViewProvider`, so it survives
 * in-app navigation, and is remembered per browser (`useShellPrefs().dock`).
 *
 * Same-chat rule (U-2): while the main view shows the dock's chat, the dock is not rendered and the chat header's Pin to
 * the right shows pressed.
 */

export interface RightDockValue {
  item: DockItem | null;
  mode: DockMode;
  viewport: number;
  /** The expanded width, clamped to the current viewport. */
  width: number;
  collapsed: boolean;
  /** The main view shows the dock's item (same-chat rule): the dock is not rendered. */
  hiddenByMain: boolean;
  isPinned: (conversationId: string) => boolean;
  pin: (item: DockItem) => void;
  unpin: () => void;
  setWidth: (width: number) => void;
  setCollapsed: (collapsed: boolean) => void;
}

const RightDockContext = createContext<RightDockValue | null>(null);

/** The dock, or null outside the shell (the `?window=1` window, static renders): callers then offer no Pin. */
export function useRightDock(): RightDockValue | null {
  return useContext(RightDockContext);
}

const setDock = (next: Parameters<ReturnType<typeof useShellPrefs.getState>["setDock"]>[0]) =>
  useShellPrefs.getState().setDock(next);

/** The dock's changes, saved at once in `ocw.shell`. */
export const dockActions = {
  /** One item at a time: pinning another replaces it, expanded. */
  pin(item: DockItem) {
    setDock((p) => ({ ...p, item, collapsed: false, autoCollapsed: false }));
  },
  unpin() {
    setDock((p) => (p.item ? { ...p, item: null, collapsed: false, autoCollapsed: false } : p));
  },
  setWidth(width: number, viewport: number) {
    setDock((p) => {
      const w = clampDockWidth(width, viewport);
      return w === p.width ? p : { ...p, width: w };
    });
  },
  /** A collapse or expand by the person is never automatic (a thread panel closing won't undo it). */
  setCollapsed(collapsed: boolean) {
    setDock((p) =>
      p.collapsed === collapsed && !p.autoCollapsed ? p : { ...p, collapsed, autoCollapsed: false },
    );
  },
  threadPanel(open: boolean) {
    setDock((p) => dockAfterThreadPanel(p, open));
  },
};

function subscribeResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/** The viewport width, live (1440 during a server render: the shell renders only in the browser). */
function useViewportWidth(): number {
  return useSyncExternalStore(
    subscribeResize,
    () => window.innerWidth,
    () => 1440,
  );
}

const readDock = () => useShellPrefs.getState().dock;

/**
 * The stored dock prefs, live. The server snapshot is the current state too: the shell renders only in the browser
 * (behind `/me`), so there is no server markup to match, and static renders (tests) see what was set.
 */
function useDockPrefs() {
  return useSyncExternalStore(useShellPrefs.subscribe, readDock, readDock);
}

export function RightDockProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const viewport = useViewportWidth();
  const prefs = useDockPrefs();

  const value = useMemo<RightDockValue>(() => {
    const pinnedId = prefs.item?.kind === "agent_chat" ? prefs.item.conversationId.toLowerCase() : null;
    return {
      item: prefs.item,
      mode: dockMode(viewport),
      viewport,
      width: clampDockWidth(prefs.width, viewport),
      collapsed: prefs.collapsed,
      hiddenByMain: dockShownInMain(pathname, prefs.item),
      isPinned: (conversationId) => pinnedId !== null && pinnedId === conversationId.toLowerCase(),
      pin: dockActions.pin,
      unpin: dockActions.unpin,
      setWidth: (width) => dockActions.setWidth(width, viewport),
      setCollapsed: dockActions.setCollapsed,
    };
  }, [prefs, viewport, pathname]);

  return <RightDockContext.Provider value={value}>{children}</RightDockContext.Provider>;
}

/** The dock beside the page: a flex sibling of the page column at ≥ 1280, an overlay of its right edge below. */
export function RightDock() {
  const dock = useRightDock();
  if (!dock?.item || dock.hiddenByMain) return null;
  if (dock.mode === "sheet" || dock.collapsed) return null;
  return <DockContent item={dock.item}>{(view) => <DockFrame dock={dock} view={view} />}</DockContent>;
}

/** The expanded dock: the region with its header and body (§ 7.3). */
function DockFrame({ dock, view }: { dock: RightDockValue; view: DockView }) {
  const item = dock.item;
  if (!item) return null;
  const chrome: DockChrome = {
    mode: dock.mode,
    onCollapse: () => dock.setCollapsed(true),
    onClose: dock.unpin,
    onUnpin: dock.unpin,
  };
  return (
    <div
      className={dock.mode === "overlay" ? "absolute inset-y-0 right-0 z-30 flex shadow-xl" : "flex shrink-0"}
    >
      <aside
        id="right-dock"
        tabIndex={-1}
        aria-label={view.title ? `Pinned chat: ${view.title}` : "Pinned chat"}
        data-testid="right-dock"
        data-kind={item.kind}
        data-mode={dock.mode}
        style={{ width: dock.width, ...(view.accent ? { borderTopColor: view.accent } : {}) }}
        className="flex h-full min-h-0 flex-col border-t-2 border-l bg-background outline-none"
      >
        {view.header(chrome)}
        {/* Plan 32: the activity strip (Working… · Stop) goes here, under the header, while a turn runs. */}
        <div className="flex min-h-0 flex-1">{view.body(chrome)}</div>
      </aside>
    </div>
  );
}
