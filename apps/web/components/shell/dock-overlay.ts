"use client";
import { useLayoutEffect, useRef } from "react";
import type { DockMode } from "@/lib/right-dock";

type Layer = { mode: DockMode; hasItem: boolean; collapsed: boolean; hiddenByMain: boolean };
export function dockOverlayActive(layer: Layer) {
  return layer.mode === "overlay" && layer.hasItem && !layer.collapsed && !layer.hiddenByMain;
}
type Key = { key: string; shiftKey: boolean; defaultPrevented: boolean; inside: boolean; nested: boolean };
export function dockKeyboardAction(e: Key, index: number, count: number) {
  if (e.defaultPrevented || !e.inside || e.nested) return null;
  if (e.key === "Escape") return "dismiss";
  if (e.key !== "Tab") return null;
  if (count === 0) return "root";
  if (e.shiftKey && index <= 0) return "last";
  if (!e.shiftKey && (index < 0 || index === count - 1)) return "first";
  return null;
}

const visible = (el: HTMLElement | null): el is HTMLElement =>
  Boolean(
    el?.isConnected &&
      el.getClientRects().length &&
      !el.matches(":disabled") &&
      !el.closest('[inert],[hidden],[aria-hidden="true"]') &&
      getComputedStyle(el).visibility !== "hidden",
  );
const focusables = 'a[href],button,input,select,textarea,[tabindex],[contenteditable="true"]';

/** Keep the same mounted composer across the overlay/split transition.
 * Only the shell's sibling columns become inert. A nested dialog portal
 * still controls its own focus and dismisses before this layer. */
export function useDockOverlay(active: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    closeRef.current = close;
  }, [close]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!active || !root?.parentElement) return;
    const outside = document.activeElement;
    const previous =
      outside instanceof HTMLElement && outside !== document.body && !root.contains(outside) ? outside : null;
    const blocked = Array.from(root.parentElement.children).filter(
      (el): el is HTMLElement => el !== root && el instanceof HTMLElement && !el.inert,
    );
    for (const el of blocked) el.inert = true;
    const first = root.querySelector<HTMLElement>('[data-testid="dock-collapse"]') ?? root;
    if (!root.contains(document.activeElement)) first.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || !["Escape", "Tab"].includes(e.key)) return;
      const target = e.target instanceof Element ? e.target : null;
      const nested = target?.closest('[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"]');
      const items = Array.from(root.querySelectorAll<HTMLElement>(focusables)).filter(
        (el) => el.tabIndex >= 0 && visible(el),
      );
      const action = dockKeyboardAction(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          defaultPrevented: e.defaultPrevented,
          inside: root.contains(target),
          nested: Boolean(nested && nested !== root),
        },
        items.findIndex((el) => el === document.activeElement),
        items.length,
      );
      if (!action) return;
      e.preventDefault();
      if (action === "dismiss") closeRef.current();
      else (action === "root" ? root : action === "last" ? items.at(-1) : items[0])?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      for (const el of blocked) el.inert = false;
      queueMicrotask(() => {
        // On resize a visible split retains its current focus and draft.
        if (root.isConnected && root.contains(document.activeElement)) return;
        if (document.activeElement !== document.body && document.activeElement !== null) return;
        const trigger = visible(previous)
          ? previous
          : document.querySelector<HTMLElement>(
              '[data-testid="dock-expand"],[data-testid="pinned-chat-button"]',
            );
        if (visible(trigger)) trigger.focus({ preventScroll: true });
        else
          document
            .querySelector<HTMLElement>('main h1[tabindex="-1"],main [data-testid="agent-switcher"]')
            ?.focus();
      });
    };
  }, [active]);
  return ref;
}
