"use client";

import { useEffect } from "react";

/**
 * The window behaviour of 07.23 (UI-SPEC § 7.7), shared with the file window (07.25 D-24, § 3.3.3): a same-origin link
 * clicked in a `?window=1` window opens in the window that opened it (the web popup's opener), else in a new tab (the
 * desktop app hands it to the system browser), so the window never becomes a second copy of the app with its own
 * notifier. Downloads, new-tab clicks, explicit targets and other origins are left to the browser (T-0725-32-S: only
 * this app's own links drive the opener). `agent-window.tsx` keeps its private copy this phase (deduplication deferred).
 */

/** Navigates the opener to `href` and focuses it; without a reachable opener, a new tab. Never this window. */
export function openInOpener(href: string): void {
  const opener = window.opener as Window | null;
  if (opener && !opener.closed) {
    try {
      opener.location.assign(href);
      opener.focus();
      return;
    } catch {
      // Not reachable (another origin took the opener): a new tab instead.
    }
  }
  window.open(href, "_blank", "noopener");
}

export function useLinksOpenInOpener(): void {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!(a instanceof HTMLAnchorElement) || a.hasAttribute("download")) return;
      if (a.target && a.target !== "_self") return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      openInOpener(url.href);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
}
