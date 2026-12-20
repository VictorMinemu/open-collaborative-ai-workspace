"use client";
import { useLayoutEffect, useRef } from "react";

type View = Pick<VisualViewport, "height" | "offsetTop" | "scale">;
export function composerBounds(layoutHeight: number, view: View | null) {
  // Pinch-zoom pans the page. Only the on-screen keyboard should move the tray.
  const keyboard = view && view.scale === 1 && Number.isFinite(view.height) && view.height > 0;
  const visible = keyboard ? Math.min(layoutHeight, view.height) : layoutHeight;
  const inset = keyboard
    ? Math.max(
        0,
        Math.round(
          layoutHeight - visible - (Number.isFinite(view.offsetTop) ? Math.max(0, view.offsetTop) : 0),
        ),
      )
    : 0;
  return {
    inset,
    compact: visible <= 560,
    tray: Math.max(120, Math.floor(visible * 0.53)),
    editor: Math.max(44, Math.min(240, Math.floor(visible * 0.24))),
  };
}
export function dispatchOnce() {
  let sent = false;
  return {
    claim() {
      if (sent) return false;
      sent = true;
      return true;
    },
    reset() {
      sent = false;
    },
  };
}

/** Shrink only the focused chat. A pinned composer must never shift the
 * sibling chat. The browser may already have resized its layout viewport. */
export function useComposerViewport() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const view = window.visualViewport;
    const measure = () => {
      const focused = root.contains(document.activeElement);
      const { inset, editor, tray, compact } = composerBounds(window.innerHeight, focused ? view : null);
      const viewportBottom = window.innerHeight - inset;
      const overlap = Math.max(0, Math.min(inset, root.getBoundingClientRect().bottom - viewportBottom));
      root.style.setProperty("--chat-inset", `${overlap}px`);
      root.style.setProperty("--chat-editor", `${editor}px`);
      root.style.setProperty("--chat-tray", compact ? `${tray}px` : "none");
      root.style.setProperty("--chat-overflow", compact ? "auto" : "visible");
    };
    let frame = 0;
    function refresh() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    }
    measure();
    view?.addEventListener("resize", refresh);
    view?.addEventListener("scroll", refresh);
    window.addEventListener("resize", refresh);
    root.addEventListener("focusin", refresh);
    root.addEventListener("focusout", refresh);
    return () => {
      cancelAnimationFrame(frame);
      view?.removeEventListener("resize", refresh);
      view?.removeEventListener("scroll", refresh);
      window.removeEventListener("resize", refresh);
      root.removeEventListener("focusin", refresh);
      root.removeEventListener("focusout", refresh);
    };
  }, []);
  return ref;
}
