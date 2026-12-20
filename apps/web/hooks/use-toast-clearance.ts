"use client";

import { type RefObject, useEffect } from "react";

/** Added to the bottom offset of the app's toasts (components/ui/sonner.tsx). */
export const TOAST_CLEARANCE_VAR = "--toast-clearance";

// A dock and a main pane can be mounted in the same document. Keep both send controls reachable.
export const TOAST_TOP_CLEARANCE_VAR = "--toast-top-clearance";
const edges = {
  top: { property: TOAST_TOP_CLEARANCE_VAR, nodes: new Map<HTMLElement, number>() },
  bottom: { property: TOAST_CLEARANCE_VAR, nodes: new Map<HTMLElement, number>() },
};
function publishClearance(edge: keyof typeof edges) {
  const { nodes, property } = edges[edge];
  const style = document.documentElement.style;
  if (nodes.size) style.setProperty(property, `${Math.max(...nodes.values())}px`);
  else style.removeProperty(property);
}

/**
 * Keep notifications clear of the bottom composer or the top navigation on phones.
 * Use the actual edge of the control so large text and safe-area padding are included.
 */
export function useToastClearance(
  ref: RefObject<HTMLElement | null>,
  edge: keyof typeof edges = "bottom",
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const box = el.getBoundingClientRect();
      const distance = edge === "top" ? box.bottom : window.innerHeight - box.top;
      edges[edge].nodes.set(el, box.height ? Math.max(0, Math.ceil(distance)) : 0);
      publishClearance(edge);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      edges[edge].nodes.delete(el);
      publishClearance(edge);
    };
  }, [ref, edge]);
}
