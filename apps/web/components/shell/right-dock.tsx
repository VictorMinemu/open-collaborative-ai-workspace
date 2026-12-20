"use client";

import { GripVertical, PanelRightOpen, X } from "lucide-react";
import { usePathname } from "next/navigation";
import {
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  clampDockWidth,
  DOCK_MIN_WIDTH,
  type DockItem,
  type DockMode,
  dockAfterThreadPanel,
  dockKeyStep,
  dockMaxWidth,
  dockMode,
  dockOnLoad,
  dockShownInMain,
} from "@/lib/right-dock";
import { cn } from "@/lib/utils";
import { type DockChrome, DockContent, type DockView } from "./dock-content";
import { dockOverlayActive, useDockOverlay } from "./dock-overlay";
import { useShellPrefs } from "./shell-context";

/**
 * The right dock (07.23 D-06, AGS-05; UI-SPEC § 7): one dock in the app shell that keeps a pinned item (an agent chat,
 * or a file since 07.25 D-24) open while the person moves around the app. It lives in `AppShell` beside `LiveViewProvider`, so it survives
 * in-app navigation, and is remembered per browser (`useShellPrefs().dock`).
 *
 * - ≥ 1280 it pushes the page (a flex sibling of the page column); 768-1279 it overlays the page's right edge and starts
 *   collapsed on load; below 768 it is a full-screen sheet opened from the top bar's `PinnedChatButton` (§ 7.2, § 7.8).
 * - The separator is a WAI-ARIA window splitter: drag (pointer capture) or keys, clamped to 320 … half the viewport,
 *   saved at once; Enter collapses to the strip (§ 7.4). No width animation: it would fight the drag (§ Motion).
 * - A channel thread panel (`[data-thread-panel]`) collapses it at ≥ 1280 and re-expands it on closing, unless the
 *   person collapsed it themselves (U-3). The thread panel itself is untouched.
 * - The split is a region and F6 moves between columns. An expanded overlay confines focus and leaves the shell inert.
 *
 * Same-chat rule (U-2): while the main view shows the dock's chat, the dock is not rendered and the chat header's Pin to
 * the right shows pressed; a file likewise hides while the Files page shows it (07.25 R4). Every label names the item by
 * its view's `noun`, so a chat reads exactly as in 07.23 and a file reads "Pinned file: …".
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
  /** Below 768: the full-screen sheet. */
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  /** The top bar's Pinned chat button: focus returns there when the sheet closes. */
  pinnedButton: RefObject<HTMLButtonElement | null>;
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

/**
 * The separator's keys (§ 7.4): the arrows, Home and End resize (each change saved at once), Enter toggles the collapse.
 * True when the key was the separator's (the caller prevents its default).
 */
export function applyDockSeparatorKey(
  key: string,
  shift: boolean,
  at: { width: number; collapsed: boolean; viewport: number },
): boolean {
  if (key === "Enter") {
    dockActions.setCollapsed(!at.collapsed);
    return true;
  }
  const next = dockKeyStep(key, at.width, shift, at.viewport);
  if (next === null) return false;
  dockActions.setWidth(next, at.viewport);
  return true;
}

function subscribeResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/** The viewport width, live; `serverWidth` during a server render (the shell itself renders only in the browser). */
function useViewportWidth(serverWidth: number): number {
  return useSyncExternalStore(
    subscribeResize,
    () => window.innerWidth,
    () => serverWidth,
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

export function RightDockProvider({
  children,
  serverViewport = 1440,
}: {
  children: ReactNode;
  /** The viewport width a static render assumes (the widest layout by default). */
  serverViewport?: number;
}) {
  const pathname = usePathname();
  const viewport = useViewportWidth(serverViewport);
  const prefs = useDockPrefs();
  const [sheetOpen, setSheetOpen] = useState(false);
  const pinnedButton = useRef<HTMLButtonElement | null>(null);
  const mode = dockMode(viewport);
  const hiddenByMain = dockShownInMain(pathname, prefs.item);

  // 768-1279: the dock starts collapsed on every load (U-3).
  useEffect(() => {
    setDock((p) => dockOnLoad(p, dockMode(window.innerWidth)));
  }, []);

  // ≥ 1280: a channel thread panel collapses the dock; its closing re-expands an automatic collapse (U-3). The panel
  // only carries `data-thread-panel`; the check is coalesced to one per frame.
  const watchThreads = mode === "push" && prefs.item !== null && !hiddenByMain;
  useEffect(() => {
    if (!watchThreads) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      dockActions.threadPanel(document.querySelector("[data-thread-panel]") !== null);
    };
    check();
    const observer = new MutationObserver(() => {
      if (frame === 0) frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [watchThreads]);

  const value = useMemo<RightDockValue>(() => {
    const pinnedId = prefs.item?.kind === "agent_chat" ? prefs.item.conversationId.toLowerCase() : null;
    return {
      item: prefs.item,
      mode,
      viewport,
      width: clampDockWidth(prefs.width, viewport),
      collapsed: prefs.collapsed,
      hiddenByMain,
      isPinned: (conversationId) => pinnedId !== null && pinnedId === conversationId.toLowerCase(),
      pin: dockActions.pin,
      unpin: dockActions.unpin,
      setWidth: (width) => dockActions.setWidth(width, viewport),
      setCollapsed: dockActions.setCollapsed,
      // The sheet is open only while it can show: a phone width, an item, and not the chat the page already shows.
      sheetOpen: sheetOpen && mode === "sheet" && prefs.item !== null && !hiddenByMain,
      setSheetOpen,
      pinnedButton,
    };
  }, [prefs, viewport, mode, hiddenByMain, sheetOpen]);

  return <RightDockContext.Provider value={value}>{children}</RightDockContext.Provider>;
}

const ROOT = "[data-right-dock-root]";

/** Where focus goes inside the dock: the region when expanded, the strip's expand button when collapsed. */
function dockFocusTarget(root: Element): HTMLElement | null {
  return (
    root.querySelector<HTMLElement>("#right-dock") ??
    root.querySelector<HTMLElement>('[data-testid="dock-expand"]')
  );
}

/** The dock beside the page: a flex sibling of the page column at ≥ 1280, an overlay of its right edge below. */
export function RightDock() {
  const dock = useRightDock();
  const [drag, setDrag] = useState<number | null>(null);
  // After a collapse or expand by the person, focus follows to the control that undoes it.
  const focusNext = useRef<string | null>(null);
  const outside = useRef<HTMLElement | null>(null);
  const shown =
    !!dock?.item &&
    !dock.hiddenByMain &&
    (dock.mode === "push" || (dock.mode === "overlay" && dock.collapsed));

  useEffect(() => {
    const id = focusNext.current;
    if (!id) return;
    focusNext.current = null;
    document.querySelector<HTMLElement>(`${ROOT} [data-testid="${id}"]`)?.focus();
  });

  // F6: between the page and the dock (it never takes focus on its own). A live view that took the key first wins.
  useEffect(() => {
    if (!shown) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "F6" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
      const root = document.querySelector(ROOT);
      if (!root) return;
      e.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      if (active && root.contains(active)) {
        const back = outside.current;
        if (back?.isConnected) back.focus();
        else document.querySelector<HTMLElement>("main")?.focus();
        return;
      }
      outside.current = active && active !== document.body ? active : null;
      dockFocusTarget(root)?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown]);

  if (!dock?.item || dock.hiddenByMain) return null;
  const item = dock.item;
  if (dock.mode === "sheet") return <DockSheet dock={dock} item={item} />;

  const collapse = (collapsed: boolean) => {
    focusNext.current = collapsed ? "dock-expand" : "dock-collapse";
    dock.setCollapsed(collapsed);
  };

  return (
    <DockContent item={item}>
      {(view) =>
        dock.collapsed ? (
          <DockCollapsedStrip dock={dock} view={view} onExpand={() => collapse(false)} />
        ) : (
          <DockFrame
            dock={dock}
            item={item}
            view={view}
            width={drag ?? dock.width}
            onCollapse={() => collapse(true)}
            separator={
              <DockSeparator
                noun={view.noun}
                width={drag ?? dock.width}
                max={dockMaxWidth(dock.viewport)}
                onDrag={setDrag}
                onCommit={(w) => {
                  dock.setWidth(w);
                  setDrag(null);
                }}
                onKey={(e) => {
                  const handled = applyDockSeparatorKey(e.key, e.shiftKey, {
                    width: dock.width,
                    collapsed: dock.collapsed,
                    viewport: dock.viewport,
                  });
                  if (!handled) return;
                  e.preventDefault();
                  if (e.key === "Enter") focusNext.current = "dock-expand";
                }}
              />
            }
          />
        )
      }
    </DockContent>
  );
}

/** The region's name: "Pinned chat: {title}", "Pinned file: {name}" (§ 7.3; 07.25 § 3.3.2). */
const pinnedName = (view: DockView) => `Pinned ${view.noun}${view.title ? `: ${view.title}` : ""}`;

const frameClass = (mode: DockMode) =>
  mode === "overlay" ? "absolute inset-y-0 right-0 z-30 flex shadow-xl" : "flex shrink-0";

/** The expanded dock groups its separator with the panel it controls (§ 7.3). */
function DockFrame({
  dock,
  item,
  view,
  width,
  onCollapse,
  separator,
}: {
  dock: RightDockValue;
  item: DockItem;
  view: DockView;
  width: number;
  onCollapse: () => void;
  separator: ReactNode;
}) {
  const chrome: DockChrome = { mode: dock.mode, onCollapse, onClose: dock.unpin, onUnpin: dock.unpin };
  const overlay = dockOverlayActive({ ...dock, hasItem: true });
  const frame = useDockOverlay(overlay, onCollapse);
  return (
    <div
      ref={frame}
      data-right-dock-root=""
      className={frameClass(dock.mode)}
      {...(overlay
        ? { role: "dialog", "aria-modal": true, "aria-label": pinnedName(view), tabIndex: -1 }
        : {})}
    >
      <aside
        className="flex min-h-0"
        aria-label={pinnedName(view)}
        data-testid="right-dock"
        data-kind={item.kind}
        data-mode={dock.mode}
      >
        {separator}
        <div
          id="right-dock"
          tabIndex={-1}
          style={{ width, ...(view.accent ? { borderTopColor: view.accent } : {}) }}
          className="flex h-full min-h-0 flex-col border-t-2 border-l bg-background pt-[env(safe-area-inset-top)] outline-none"
        >
          {view.header(chrome)}
          {/* The activity strip (Working… · Stop) opens the body: the chat body owns the typing state (dock-content). */}
          <div className="flex min-h-0 flex-1">{view.body(chrome)}</div>
        </div>
      </aside>
    </div>
  );
}

/**
 * The WAI-ARIA window splitter (§ 7.4): an 8 px hit area straddling the dock's border; hover or focus shows the line and
 * the grip. Its value is the dock's width: ← widens, → narrows, Shift by 64, Home/End the bounds, Enter collapses. A drag
 * sets the width live (the page can't select text meanwhile) and saves it on release.
 */
function DockSeparator({
  noun,
  width,
  max,
  onDrag,
  onCommit,
  onKey,
}: {
  noun: DockView["noun"];
  width: number;
  max: number;
  onDrag: (width: number) => void;
  onCommit: (width: number) => void;
  onKey: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const id = e.pointerId;
    el.setPointerCapture(id);
    const page = document.body.classList;
    page.add("select-none", "cursor-col-resize");
    const widthAt = (x: number) => clampDockWidth(window.innerWidth - x, window.innerWidth);
    const move = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === id) onDrag(widthAt(ev.clientX));
    };
    const up = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== id) return;
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      page.remove("select-none", "cursor-col-resize");
      onCommit(widthAt(ev.clientX));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    onDrag(widthAt(e.clientX));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-controls="right-dock"
      aria-label={`Resize pinned ${noun}`}
      aria-valuenow={width}
      aria-valuemin={DOCK_MIN_WIDTH}
      aria-valuemax={max}
      aria-valuetext={`${width} pixels wide`}
      tabIndex={0}
      data-testid="dock-separator"
      onKeyDown={onKey}
      onPointerDown={onPointerDown}
      className="group relative z-10 -mx-1 w-2 shrink-0 cursor-col-resize touch-none outline-none"
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-ring opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
      />
      <span
        aria-hidden
        className="absolute top-1/2 left-1/2 flex h-8 w-3 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-sm border bg-background text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-focus-visible:ring-[3px] group-focus-visible:ring-ring/40"
      >
        <GripVertical className="size-3" />
      </span>
    </div>
  );
}

/**
 * The collapsed dock (§ 7.4): a 48 px strip with the item's tile, which expands it, and Close. An 8 px agent-colour dot
 * marks new messages while it is collapsed. In the overlay range it overlays the right edge (no page reflow). A file
 * shows its type tile on `bg-muted` and never a dot (07.25 § 3.3.2: files have no news).
 */
function DockCollapsedStrip({
  dock,
  view,
  onExpand,
}: {
  dock: RightDockValue;
  view: DockView;
  onExpand: () => void;
}) {
  const name = `Show pinned ${view.noun}${view.title ? `: ${view.title}` : ""}${view.unread ? " (new messages)" : ""}`;
  return (
    <div
      data-right-dock-root=""
      data-testid="dock-collapsed"
      className={cn(
        "flex w-12 shrink-0 flex-col items-center gap-1 border-l bg-sidebar/50 py-2",
        dock.mode === "overlay" && "absolute inset-y-0 right-0 z-30 bg-sidebar shadow-xl",
      )}
    >
      <button
        type="button"
        aria-label={name}
        title={name}
        aria-expanded="false"
        data-testid="dock-expand"
        onClick={onExpand}
        style={!view.tile && view.soft ? { backgroundColor: view.soft } : undefined}
        className={cn(
          "relative flex size-9 items-center justify-center rounded-lg text-[18px] leading-none outline-none transition-[filter] hover:brightness-95 focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:size-11 dark:hover:brightness-110",
          view.tile && "bg-muted",
        )}
      >
        {view.tile ?? <span aria-hidden>{view.glyph}</span>}
        {view.unread ? (
          <span
            data-testid="dock-unread"
            aria-hidden
            style={view.accent ? { backgroundColor: view.accent } : undefined}
            className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary ring-2 ring-sidebar"
          />
        ) : null}
      </button>
      <button
        type="button"
        aria-label={`Close pinned ${view.noun}`}
        title={`Close pinned ${view.noun}`}
        data-testid="dock-close"
        onClick={dock.unpin}
        className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:size-11"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}

/**
 * Below 768 (§ 7.8): the dock is a full-screen sheet from the top bar's Pinned chat button. It focuses its Close button
 * on open, which closes it and keeps the pin; Unpin clears the item. Focus returns to the top-bar button.
 */
function DockSheet({ dock, item }: { dock: RightDockValue; item: DockItem }) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { pinnedButton, sheetOpen } = dock;
  // The sheet is portalled outside the shell. Keep the whole background inert,
  // including the top bar and the live composer, until the sheet closes.
  useLayoutEffect(() => {
    const shell = pinnedButton.current?.closest<HTMLElement>('[data-testid="app-shell"]');
    if (!sheetOpen || !shell || shell.inert) return;
    shell.inert = true;
    return () => {
      shell.inert = false;
    };
  }, [pinnedButton, sheetOpen]);
  return (
    <Sheet open={dock.sheetOpen} onOpenChange={dock.setSheetOpen}>
      <SheetContent
        side="right"
        showClose={false}
        initialFocus={closeRef}
        finalFocus={dock.pinnedButton}
        className="w-full max-w-none border-l-0 p-0"
      >
        {dock.sheetOpen ? (
          <DockContent item={item}>
            {(view) => {
              const chrome: DockChrome = {
                mode: "sheet",
                onClose: () => dock.setSheetOpen(false),
                onUnpin: () => {
                  dock.setSheetOpen(false);
                  dock.unpin();
                },
                closeRef,
              };
              return (
                <aside
                  id="right-dock"
                  aria-label={pinnedName(view)}
                  data-testid="right-dock"
                  data-kind={item.kind}
                  data-mode="sheet"
                  style={view.accent ? { borderTopColor: view.accent } : undefined}
                  className="flex h-full min-h-0 flex-col border-t-2 bg-background pt-[env(safe-area-inset-top)]"
                >
                  {view.header(chrome)}
                  {/* The activity strip opens the body, under this header (dock-content). */}
                  <div className="flex min-h-0 flex-1 pb-[env(safe-area-inset-bottom)]">
                    {view.body(chrome)}
                  </div>
                </aside>
              );
            }}
          </DockContent>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/**
 * The phone top bar's Pinned chat button (§ 7.8): only with a dock item, and not while the Agent section shows that
 * chat. It opens the full-screen dock sheet.
 */
export function PinnedChatButton() {
  const dock = useRightDock();
  if (!dock?.item || dock.hiddenByMain) return null;
  return (
    <DockContent item={dock.item}>
      {(view) => {
        const name = `Open pinned ${view.noun}${view.title ? `: ${view.title}` : ""}`;
        return (
          <button
            ref={dock.pinnedButton}
            type="button"
            aria-label={name}
            title={name}
            data-testid="pinned-chat-button"
            onClick={() => dock.setSheetOpen(true)}
            className="relative inline-flex size-11 items-center justify-center rounded-lg text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40"
          >
            <PanelRightOpen className="size-5" />
            {view.accent ? (
              <span
                aria-hidden
                style={{ backgroundColor: view.accent }}
                className="absolute top-2 right-2 size-2 rounded-full ring-2 ring-background"
              />
            ) : null}
          </button>
        );
      }}
    </DockContent>
  );
}
