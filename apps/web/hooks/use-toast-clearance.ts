"use client";

import { type RefObject, useEffect, useRef } from "react";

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

/** One node being watched, what it is watched for (`key`, the edge) and how to stop watching it. */
export type Followed<T> = { el: T; key?: string | undefined; stop: () => void };

/**
 * The watch for `el`, given the current one: kept while the node and its `key` stay, moved (old stopped first) when a
 * parent replaced the node or the key changed (IN-08: a new edge), stopped when it is gone.
 */
export function followElement<T>(
  current: Followed<T> | null,
  el: T | null,
  start: (el: T) => () => void,
  key?: string,
): Followed<T> | null {
  if (current && current.el === el && current.key === key) return current;
  current?.stop();
  return el ? { el, key, stop: start(el) } : null;
}

function watch(el: HTMLElement, edge: keyof typeof edges): () => void {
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
}

/**
 * Keep notifications clear of the bottom composer or the top navigation on phones.
 * Use the actual edge of the control so large text and safe-area padding are included.
 */
export function useToastClearance(
  ref: RefObject<HTMLElement | null>,
  edge: keyof typeof edges = "bottom",
): void {
  const followed = useRef<Followed<HTMLElement> | null>(null);
  // Every commit: a parent can replace the node behind `ref` (the Agent section's work dialogue remounts the chat once
  // the interview strip leaves), and the clearance must follow the node on screen, not the detached one.
  useEffect(() => {
    followed.current = followElement(followed.current, ref.current, (el) => watch(el, edge), edge);
  });
  useEffect(
    () => () => {
      followed.current = followElement(followed.current, null, () => () => {});
    },
    [],
  );
}
