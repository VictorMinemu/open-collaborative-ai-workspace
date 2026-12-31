"use client";

import { DragDropProvider, DragOverlay, PointerSensor, useDraggable } from "@dnd-kit/react";
import { ArrowDown, ArrowUp, Ellipsis, ListRestart } from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMediaQuery } from "@/hooks/use-media-query";
import { dragActivation } from "@/lib/drag-activation";
import { cn } from "@/lib/utils";
import { type Block, moveStep, moveToSlot, orderToSave, type SortableList, slotAt } from "./order";

/**
 * The person's own order in the Work Zone sidebar (ADR-0177): by dragging a row, by "Move up" / "Move down" in its menu
 * and by Alt+↑ / Alt+↓ on it. A row only moves inside its own list. dnd-kit gives the press, the floating row and the
 * scroll near the edges; where a drop lands is read from the rows on screen, so nothing moves in the page until the
 * person lets go. On touch a hold picks the row up; letting go in the same place opens the row's menu instead.
 */

/** What a list holds, for the words around it. */
export function listNoun(key: string): string {
  if (key === "wz:sections") return "section";
  if (key === "wz:personal") return "repository";
  if (key.startsWith("wz:unit:")) return "project";
  return key.startsWith("wz:session:") ? "child session" : "session";
}

interface OrderApi {
  lists: ReadonlyMap<string, SortableList>;
  move: (list: string, id: string, name: string, to: "up" | "down") => void;
  reset: (list: string) => void;
  dragging: RefObject<Drag | null>;
}
const OrderContext = createContext<OrderApi | null>(null);

interface Drag {
  list: string;
  id: string;
  name: string;
  touch: boolean;
  /** The pointer now and where it was picked up. */
  at: { x: number; y: number };
  from: { x: number; y: number };
  moved: boolean;
  /** The drawn ids after a drop here; null = the drop does nothing. */
  next: string[] | null;
}

/** The menu buttons and the "+" of a row are their own controls: a press on them never drags. */
const pointer = PointerSensor.configure({
  activationConstraints: dragActivation,
  preventActivation: (event) =>
    event.target instanceof Element && event.target.closest("[data-row-actions],[data-no-drag]") !== null,
});
const SENSORS = [pointer];

type PluginsFn = Extract<
  NonNullable<ComponentProps<typeof DragDropProvider>["plugins"]>,
  (...args: never[]) => unknown
>;
/**
 * Without dnd-kit's Accessibility plugin: it would turn each link into a button that is picked up with Enter. The rows
 * stay links, the menu and Alt+arrows move them, and this file announces. Found as the board does (the class is not
 * exported; it is the first of the defaults).
 */
const plugins: PluginsFn = (defaults) => {
  const named = defaults.findIndex((p) => typeof p === "function" && p.name === "Accessibility");
  return defaults.filter((_, i) => i !== Math.max(named, 0));
};

const rowsIn = (nav: Element, list: string) => [
  ...nav.querySelectorAll<HTMLElement>(`[data-sort-list="${CSS.escape(list)}"]`),
];

/** A row with everything that moves with it: a section's rows, a project's sessions, a session's child sessions. */
function blockOf(nav: Element, row: HTMLElement): Block {
  const list = row.dataset.sortList ?? "";
  const top = row.getBoundingClientRect().top;
  const frame =
    list === "wz:sections"
      ? row.closest("section")
      : list === "wz:personal" || list.startsWith("wz:unit:")
        ? row.closest("li")
        : (rowsIn(nav, `wz:session:${row.dataset.sortId}`).at(-1) ?? row);
  return { top, bottom: (frame ?? row).getBoundingClientRect().bottom };
}

/** Opens the row's ⋯ menu as its own right-click does (`SessionRowActions`, `RowOrderMenu`). */
function openRowMenu(row: Element | null | undefined): void {
  row
    ?.querySelector('button[aria-haspopup="menu"]')
    ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
}

/**
 * The click that ends a drag opens nothing. dnd-kit stops watching at the release, before a finger's click arrives, and
 * at Escape, while the button is still down. This one waits for the release and the click after it. A click from the
 * keyboard (`detail` 0) is never that one.
 */
function swallowClick(): void {
  const watch = new AbortController();
  const { signal } = watch;
  const stop = () => watch.abort();
  const released = () => {
    // A new press is a new gesture.
    window.addEventListener("pointerdown", stop, { capture: true, signal });
    setTimeout(stop, 400);
  };
  window.addEventListener(
    "click",
    (e) => {
      if (e.detail === 0) return;
      e.preventDefault();
      e.stopPropagation();
    },
    { capture: true, signal },
  );
  for (const type of ["pointerup", "pointercancel"])
    window.addEventListener(type, released, { capture: true, once: true, signal });
}

const position = (shown: readonly string[], id: string) =>
  `position ${shown.indexOf(id) + 1} of ${shown.length}`;

const SLIDE = { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" } as const;

export function SidebarOrderProvider({
  nav,
  lists,
  saved,
  save,
  onDragging,
  children,
}: {
  /** The mounted sidebar, null while there is none (a phone's drawer). */
  nav: HTMLElement | null;
  lists: ReadonlyMap<string, SortableList>;
  /** The order kept for a list at this moment. */
  saved: (list: string) => readonly string[] | undefined;
  /** Keeps a list's order; empty = automatic. */
  save: (list: string, items: string[]) => void;
  /** While true the caller keeps drawing the same rows, so an answer that arrives never moves them under the pointer. */
  onDragging: (dragging: boolean) => void;
  children: ReactNode;
}) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [live, setLive] = useState("");
  const [line, setLine] = useState<{ top: number; left: number; width: number } | null>(null);
  const [ghost, setGhost] = useState<{ name: string; section: boolean } | null>(null);
  const dragging = useRef<Drag | null>(null);
  const stopTracking = useRef<(() => void) | null>(null);
  /** Where each row was before a change of order, to slide the others from there; and the row that was dropped. */
  const before = useRef<{ tops: Map<string, number>; dropped: string | null } | null>(null);

  // The same words twice are still news.
  const say = useCallback((text: string) => setLive((prev) => (prev === text ? `${text} ` : text)), []);

  const change = useCallback(
    (list: string, items: string[], dropped: string | null = null) => {
      if (nav && !reducedMotion) {
        const rows = [...nav.querySelectorAll<HTMLElement>("[data-sort-list]")];
        before.current = {
          dropped,
          tops: new Map(rows.map((r) => [r.dataset.sortId ?? "", r.getBoundingClientRect().top])),
        };
      }
      save(list, items);
    },
    [nav, reducedMotion, save],
  );

  // Slides what changed place, once the new order is drawn. A row inside a sliding section moves with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `lists` is the trigger: the rows were just drawn from it
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was || !nav) return;
    const slid = new Map<Element, number>();
    for (const row of nav.querySelectorAll<HTMLElement>("[data-sort-list]")) {
      const top = was.tops.get(row.dataset.sortId ?? "");
      if (top === undefined) continue;
      const frame = row.dataset.sortList === "wz:sections" ? row.closest("section") : row.closest("li");
      if (!frame) continue;
      let by = top - row.getBoundingClientRect().top;
      for (const [outer, moved] of slid) if (outer !== frame && outer.contains(frame)) by -= moved;
      if (Math.abs(by) < 1) continue;
      slid.set(frame, by);
      if (row.dataset.sortId === was.dropped) frame.animate({ opacity: [0.4, 1] }, SLIDE);
      else frame.animate({ transform: [`translateY(${by}px)`, "none"] }, SLIDE);
    }
  }, [lists, nav]);

  const move = useCallback(
    (key: string, id: string, name: string, to: "up" | "down") => {
      const list = lists.get(key);
      if (!list) return;
      const next = moveStep(list.shown, id, to);
      if (!next) {
        say(`${name} is already ${to === "up" ? "first" : "last"}.`);
        return;
      }
      change(key, orderToSave(next, list.rest, saved(key)));
      say(`${name} moved to ${position(next, id)}.`);
      requestAnimationFrame(() =>
        nav?.querySelector(`[data-sort-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }),
      );
    },
    [lists, saved, change, say, nav],
  );
  const reset = useCallback(
    (key: string) => {
      change(key, []);
      say(`The ${listNoun(key)} order is automatic again.`);
    },
    [change, say],
  );

  /** The drop line and what a drop would leave, for the pointer where it is now. */
  const aim = useCallback(() => {
    const drag = dragging.current;
    const list = drag && lists.get(drag.list);
    if (!drag || !nav || !list) return;
    const { x, y } = drag.at;
    if (Math.hypot(x - drag.from.x, y - drag.from.y) > 8) drag.moved = true;
    const box = nav.getBoundingClientRect();
    const byId = new Map(rowsIn(nav, drag.list).map((r) => [r.dataset.sortId, r]));
    const rows = list.shown.flatMap((id) => byId.get(id) ?? []);
    const blocks = rows.map((r) => blockOf(nav, r));
    const inside = x > box.left - 24 && x < box.right + 24 && rows.length === list.shown.length;
    const slot = inside && drag.moved ? slotAt(blocks, y) : null;
    drag.next = slot === null ? null : moveToSlot(list.shown, drag.id, slot);
    const first = rows[0]?.getBoundingClientRect();
    if (slot === null || !drag.next || !first) {
      setLine(null);
      return;
    }
    const above = blocks[slot - 1]?.bottom;
    const below = blocks[slot]?.top;
    const edge = (above ?? 0) + (below ?? 0);
    const inset = Number(rows[0]?.dataset.sortInset ?? 0);
    setLine({
      top: (above !== undefined && below !== undefined ? edge / 2 : edge) - box.top,
      left: first.left - box.left + inset,
      width: first.width - inset,
    });
  }, [lists, nav]);

  // Rows only move on screen by scrolling during a drag; the pointer is followed here, before dnd-kit stops the event.
  const track = () => {
    const onMove = (e: PointerEvent) => {
      if (!dragging.current) return;
      dragging.current.at = { x: e.clientX, y: e.clientY };
      aim();
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("scroll", aim, true);
    stopTracking.current = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("scroll", aim, true);
    };
  };
  useEffect(() => () => stopTracking.current?.(), []);

  const end = (canceled: boolean) => {
    const drag = dragging.current;
    stopTracking.current?.();
    stopTracking.current = null;
    dragging.current = null;
    setLine(null);
    setGhost(null);
    onDragging(false);
    if (!drag) return;
    const list = lists.get(drag.list);
    if (canceled) say(`Move cancelled. ${drag.name} is where it was.`);
    else if (drag.next && list) {
      change(drag.list, orderToSave(drag.next, list.rest, saved(drag.list)), drag.id);
      say(`${drag.name} moved to ${position(drag.next, drag.id)}.`);
    } else if (drag.touch && !drag.moved) {
      const row = nav?.querySelector(`[data-sort-id="${CSS.escape(drag.id)}"]`);
      // After the click that ends the touch, which would close it again.
      setTimeout(() => openRowMenu(row), 50);
    }
  };

  /** Alt+↑ / Alt+↓ on a row, before its ⋯ takes the arrow to open; the other keys stay with `useSidebarKeys`. */
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    // An open menu or dialog of the row reaches here through the React tree: its keys are its own.
    const target = e.target as HTMLElement;
    const row = nav?.contains(target) ? target.closest<HTMLElement>("[data-sort-list]") : null;
    const { sortList, sortId, sortName } = row?.dataset ?? {};
    if (!sortList || !sortId) return;
    e.preventDefault();
    e.stopPropagation();
    move(sortList, sortId, sortName ?? "", e.key === "ArrowUp" ? "up" : "down");
  };

  const api = useMemo((): OrderApi => ({ lists, move, reset, dragging }), [lists, move, reset]);
  return (
    <OrderContext.Provider value={api}>
      <DragDropProvider
        sensors={SENSORS}
        plugins={plugins}
        onDragStart={({ operation: { source, position: at }, nativeEvent }) => {
          const data = source?.data as Pick<Drag, "list" | "id" | "name"> | undefined;
          if (!data) return;
          const start = { x: at.initial.x, y: at.initial.y };
          dragging.current = {
            list: data.list,
            id: data.id,
            name: data.name,
            touch: nativeEvent instanceof PointerEvent && nativeEvent.pointerType === "touch",
            at: start,
            from: start,
            moved: false,
            next: null,
          };
          track();
          swallowClick();
          setGhost({ name: data.name, section: data.list === "wz:sections" });
          onDragging(true);
          say(`Moving ${data.name}. Press Escape to cancel.`);
        }}
        onDragEnd={({ canceled }) => end(canceled)}
      >
        <div className="contents" onKeyDownCapture={onKeyDown}>
          {children}
        </div>
        {line ? (
          <div
            aria-hidden
            data-testid="sidebar-drop-line"
            style={line}
            className="pointer-events-none absolute z-20 -mt-px h-0.5 rounded-full bg-primary before:absolute before:top-1/2 before:left-0 before:size-1.5 before:-translate-y-1/2 before:rounded-full before:bg-primary"
          />
        ) : null}
        <DragOverlay dropAnimation={null} className="absolute">
          {ghost ? (
            <div
              data-testid="sidebar-drag-ghost"
              className={cn(
                // Off the pointer, so it covers neither the drop line nor the row under it.
                "flex h-8 w-fit max-w-full translate-x-4 translate-y-4 items-center rounded-lg border bg-popover px-2.5 text-[13.5px] text-popover-foreground shadow-lg shadow-black/10 dark:shadow-black/40",
                ghost.section && "font-semibold text-xs",
              )}
            >
              <span className="truncate">{ghost.name}</span>
            </div>
          ) : null}
        </DragOverlay>
      </DragDropProvider>
      <p role="status" data-testid="sidebar-order-status" className="sr-only">
        {live}
      </p>
    </OrderContext.Provider>
  );
}

/**
 * A row of a list the person can order. The row inside is drawn as it always is; outside the sidebar's tree (search,
 * the fallback of a failed request) there is nothing around it.
 */
export function SortableRow(props: {
  list: string;
  id: string;
  name: string;
  /** Where the drop line starts, from the row's left edge. */
  inset?: number;
  children: ReactNode;
}) {
  const api = useContext(OrderContext);
  return api ? <Sortable {...props} api={api} /> : props.children;
}

/** Its capture handlers only keep the row's own long-press menu out of a touch drag. */
function Sortable({
  api,
  list,
  id,
  name,
  inset = 0,
  children,
}: Parameters<typeof SortableRow>[0] & { api: OrderApi }) {
  const shown = api.lists.get(list)?.shown;
  const movable = shown !== undefined && shown.length > 1 && shown.includes(id);
  const { ref, isDragSource } = useDraggable({
    id: `${list}/${id}`,
    data: { list, id, name },
    disabled: !movable,
  });
  return (
    <div
      ref={ref}
      {...(shown ? { "data-sort-list": list, "data-sort-id": id, "data-sort-inset": inset } : {})}
      data-sort-name={name}
      data-sort-dragging={isDragSource || undefined}
      className={cn(
        "min-w-0",
        movable && "pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
      )}
      onTouchStartCapture={movable ? (e) => e.stopPropagation() : undefined}
      onContextMenuCapture={(e) => {
        if (!api.dragging.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

const Keys = ({ children }: { children: string }) => (
  <kbd aria-hidden className="ml-auto pl-3 font-sans text-muted-foreground text-xs pointer-coarse:hidden">
    {children}
  </kbd>
);
const alt = () => (/Mac/.test(navigator.platform) ? "⌥" : "Alt+");

/** "Move up", "Move down" and "Reset … order" of a row; null when there is nothing to move or reset. */
export function useOrderItems(list: string | undefined, id: string, name: string): ReactNode | null {
  const api = useContext(OrderContext);
  const here = list === undefined ? undefined : api?.lists.get(list);
  if (!api || !here || list === undefined) return null;
  const up = moveStep(here.shown, id, "up") !== null;
  const down = moveStep(here.shown, id, "down") !== null;
  if (!up && !down && !here.manual) return null;
  return (
    <>
      {up ? (
        <DropdownMenuItem
          data-testid="order-up"
          aria-keyshortcuts="Alt+ArrowUp"
          className="max-md:min-h-11"
          onClick={() => api.move(list, id, name, "up")}
        >
          <ArrowUp /> Move up <Keys>{`${alt()}↑`}</Keys>
        </DropdownMenuItem>
      ) : null}
      {down ? (
        <DropdownMenuItem
          data-testid="order-down"
          aria-keyshortcuts="Alt+ArrowDown"
          className="max-md:min-h-11"
          onClick={() => api.move(list, id, name, "down")}
        >
          <ArrowDown /> Move down <Keys>{`${alt()}↓`}</Keys>
        </DropdownMenuItem>
      ) : null}
      {here.manual ? (
        <DropdownMenuItem
          data-testid="order-reset"
          className="max-md:min-h-11"
          onClick={() => api.reset(list)}
        >
          <ListRestart /> Reset {listNoun(list)} order
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

/**
 * The ⋯ of a section, project or repository row, which have no other menu. With a fine pointer it shows on the row's
 * hover or keyboard focus; on touch a hold on the row opens it, and it stays there for a screen reader only.
 */
export function RowOrderMenu({
  items,
  name,
  label = `Arrange ${name}`,
  className,
}: {
  /** From `useOrderItems`, after the row's own when it has any. */
  items: ReactNode;
  name: string;
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!items) return null;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        aria-label={label}
        data-testid="row-order-menu"
        data-row-actions=""
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen(true);
        }}
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 pointer-coarse:sr-only",
          className,
        )}
      >
        <Ellipsis aria-hidden className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{items}</DropdownMenuContent>
    </DropdownMenu>
  );
}
