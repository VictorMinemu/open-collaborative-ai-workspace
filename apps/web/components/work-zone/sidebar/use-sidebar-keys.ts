"use client";

import { type KeyboardEvent, type RefObject, useCallback, useEffect } from "react";

/**
 * Arrow keys in the Work Zone sidebar (Phase 07.10-04, UI-SPEC § Keyboard, Accessibility Contract): a small handler on
 * the `<nav>` that moves focus between the row-level targets in DOM order (section toggles, project and session links,
 * "more" rows, the foot links), skipping the "+" buttons, the projects' chevrons and the repository rows with nothing to
 * fold. No roving tabindex: Tab keeps its native order. ←/→ collapse and expand a section on its toggle, and a project
 * or a repository on its row (Enter and Space toggle natively); ArrowDown in the
 * search field enters the rows or the results, Escape clears the query and keeps focus in the field. When the focused
 * row disappears on a live update (its approval decided, its session settled), focus moves to the next row of the same
 * section, else to that section's toggle; never to the top. 07.13.1.1.2-05 (D-05): a session row's ⋯ (the shared
 * session menu's trigger, `data-row-actions`) is never an arrow stop: the order is the one it was before the ⋯, and Tab
 * reaches the ⋯ natively.
 */

/**
 * Row-level candidates: links and the buttons that expand something (toggles, inline "more"); never a "+" or a retry.
 * A Base UI menu trigger carries `aria-expanded` too, so the rows' ⋯ match here and `arrowTargets` drops them.
 */
export const TARGETS = "a[href], button[aria-expanded]";

/** The candidates the arrows stop on, in document order: a row's ⋯ (`data-row-actions`) never is one. */
export function arrowTargets<T extends Pick<Element, "hasAttribute">>(candidates: readonly T[]): T[] {
  return candidates.filter((el) => !el.hasAttribute("data-row-actions"));
}

/** What ←/→ fold from a row: the row itself when it is a toggle (a repository), or its project's chevron (ADR-0159). */
function rowToggle(target: HTMLElement): HTMLElement | null {
  if (target.hasAttribute("data-row-toggle")) return target;
  return target.closest("[data-row]")?.querySelector<HTMLElement>("button[data-row-fold]") ?? null;
}

/** A section's toggle carries the `wz-section-{key}` id (`SidebarSectionHeader`). */
const isToggle = (el: Element) => el.id.startsWith("wz-section-");

function visible(el: HTMLElement): boolean {
  return el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"], [inert]');
}

function targetsIn(root: ParentNode): HTMLElement[] {
  return arrowTargets([...root.querySelectorAll<HTMLElement>(TARGETS)]).filter(visible);
}

/** The index to focus after `key` from `index` among `count` rows; -1 = the search field; null = not ours. */
export function moveFocus(count: number, index: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown":
      return Math.min(index + 1, count - 1);
    case "ArrowUp":
      return index - 1;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Whether ←/→ on a section toggle should click it: ← collapses an expanded section, → expands a collapsed one. */
export function toggleKey(key: string, expanded: boolean): boolean {
  return (key === "ArrowLeft" && expanded) || (key === "ArrowRight" && !expanded);
}

/** Where focus goes when the focused row left the DOM: the row now at its place, else the toggle, else the sidebar. */
export function nextAfterRemoval(at: {
  sectionRows: number;
  index: number;
  hasToggle: boolean;
}): { kind: "row"; index: number } | { kind: "toggle" } | { kind: "global" } {
  if (at.index >= 0 && at.index < at.sectionRows) return { kind: "row", index: at.index };
  return at.hasToggle ? { kind: "toggle" } : { kind: "global" };
}

/**
 * Focus left the sidebar (a click on the main pane, a Tab out) while the remembered row is still there (07.10-07,
 * LO-03): forget it, so a later live removal of that row never pulls focus back into the sidebar.
 */
export function leftSidebar(at: { rowConnected: boolean; focusInside: boolean }): boolean {
  return at.rowConnected && !at.focusInside;
}

/** The rows of a section other than its toggle. */
const rowsOf = (section: Element) => targetsIn(section).filter((el) => !isToggle(el));

export function useSidebarKeys(
  /** The mounted `<nav>`, null while there is none: a phone's exists only while its drawer is open. */
  nav: HTMLElement | null,
  searchRef: RefObject<HTMLInputElement | null>,
  onClearSearch: () => void,
): (e: KeyboardEvent<HTMLElement>) => void {
  // Focus survival: remember where the focused row was; when it leaves the DOM with focus, put focus back nearby.
  useEffect(() => {
    if (!nav) return;
    let last: {
      el: HTMLElement;
      section: Element | null;
      index: number;
      toggle: HTMLElement | null;
      global: number;
    } | null = null;
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      // Focus on a row's ⋯ counts as its link: settling from there removes the row under the open menu.
      const link = target.hasAttribute("data-row-actions") && target.parentElement?.querySelector("a[href]");
      const el = (link || target) as HTMLElement;
      const all = targetsIn(nav);
      if (!all.includes(el) || isToggle(el)) {
        last = null;
        return;
      }
      const section = el.closest("section");
      last = {
        el,
        section,
        index: section ? rowsOf(section).indexOf(el) : -1,
        toggle: section?.querySelector<HTMLElement>('[id^="wz-section-"]') ?? null,
        global: all.indexOf(el),
      };
    };
    const observer = new MutationObserver(() => {
      if (!last || last.el.isConnected) return;
      const active = document.activeElement;
      // Focus already went somewhere on purpose: leave it there.
      if (active && active !== document.body) {
        last = null;
        return;
      }
      const { section, index, toggle, global } = last;
      const alive = section?.isConnected === true;
      const rows = alive && section ? rowsOf(section) : [];
      const where = nextAfterRemoval({
        sectionRows: rows.length,
        index,
        hasToggle: alive && !!toggle?.isConnected,
      });
      let next: HTMLElement | undefined;
      if (where.kind === "row") next = rows[where.index];
      else if (where.kind === "toggle") next = toggle ?? undefined;
      else {
        const all = targetsIn(nav);
        next = all[Math.min(global, all.length - 1)];
      }
      last = null;
      next?.focus();
    });
    // Decided once the focus move has settled: a row removed with focus may blur too, and must keep focus survival.
    const onFocusOut = () => {
      queueMicrotask(() => {
        if (
          last &&
          leftSidebar({
            rowConnected: last.el.isConnected,
            // A row's menu is portaled out of the sidebar, and is still the row's.
            focusInside:
              nav.contains(document.activeElement) || !!document.activeElement?.closest('[role="menu"]'),
          })
        )
          last = null;
      });
    };
    nav.addEventListener("focusin", onFocusIn);
    nav.addEventListener("focusout", onFocusOut);
    observer.observe(nav, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      nav.removeEventListener("focusin", onFocusIn);
      nav.removeEventListener("focusout", onFocusOut);
    };
  }, [nav]);

  return useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      if (!nav || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement;
      if (target === searchRef.current) {
        if (e.key === "ArrowDown") {
          const first = targetsIn(nav)[0];
          if (first) {
            e.preventDefault();
            first.focus();
          }
        } else if (e.key === "Escape" && searchRef.current?.value) {
          // Clear the query, keep focus in the field (and keep the drawer open on a phone).
          e.preventDefault();
          e.stopPropagation();
          onClearSearch();
        }
        return;
      }
      const all = targetsIn(nav);
      const index = all.indexOf(target);
      if (index < 0) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const toggle = isToggle(target) ? target : rowToggle(target);
        if (!toggle) return;
        e.preventDefault();
        if (toggleKey(e.key, toggle.getAttribute("aria-expanded") === "true")) toggle.click();
        return;
      }
      const to = moveFocus(all.length, index, e.key);
      if (to === null) return;
      e.preventDefault();
      if (to < 0) searchRef.current?.focus();
      else all[to]?.focus();
    },
    [nav, searchRef, onClearSearch],
  );
}
