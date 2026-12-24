"use client";

import { Id } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type MouseEvent, useLayoutEffect, useRef, useState } from "react";
import { useMe } from "@/lib/queries";

type Anchor = { target: string; scrollTop: number; offset: number };
export const agentLayout = (wide: boolean, detail: boolean) => ({
  list: wide || !detail,
  detail: wide || detail,
});

/** Keep one live return point in this browser only. Store an opaque row id or
 * fixed shortcut, never a URL, search string, title, message or DOM node. */
export function createListReturn() {
  let pending: { scope: string; anchor: Anchor } | null = null;
  return {
    remember(scope: string, anchor: Anchor) {
      const { target, scrollTop, offset } = anchor;
      const valid = target.startsWith("chat:")
        ? Id.safeParse(target.slice(5)).success
        : /^(?:agent-entry-[a-z-]{1,32}|agent-new-chat)$/u.test(target);
      pending =
        scope && valid && Number.isFinite(scrollTop) && Number.isFinite(offset)
          ? { scope, anchor: { target, scrollTop: Math.max(0, scrollTop), offset } }
          : null;
    },
    peek(scope: string) {
      if (pending?.scope !== scope) pending = null;
      return pending?.anchor ?? null;
    },
    take(scope: string, expected?: Anchor | null) {
      if (expected !== undefined && pending?.anchor !== expected) return null;
      const saved = pending;
      pending = null;
      return saved?.scope === scope ? saved.anchor : null;
    },
    clear() {
      pending = null;
    },
  };
}

const locations = new WeakMap<object, ReturnType<typeof createListReturn>>();
function locationFor(client: object) {
  let state = locations.get(client);
  if (!state) {
    state = createListReturn();
    locations.set(client, state);
  }
  return state;
}

export function useListReturn(agentId: string, waiting: boolean, unavailable: boolean) {
  const me = useMe({ enabled: false });
  const client = useQueryClient();
  const scope = me.data && !me.isError ? [me.data.organization.id, me.data.user.id, agentId].join("/") : "";
  // Reopen a nested shortcut on the first paint, before restoring the saved scroll offset.
  const [returnTarget] = useState(() => (scope ? locationFor(client).peek(scope)?.target : undefined));
  const ref = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const state = locationFor(client);
    if (unavailable || !scope) {
      state.clear();
      return;
    }
    if (waiting) return;
    const root = ref.current,
      scroll = scroller.current;
    if (!root || !scroll) return;
    const anchor = state.peek(scope);
    if (!anchor) return;
    const selector = anchor.target.startsWith("chat:")
      ? `[data-chat-id="${CSS.escape(anchor.target.slice(5))}"] a`
      : `[data-testid="${CSS.escape(anchor.target)}"]`;
    const row = root.querySelector<HTMLElement>(selector);
    const fallback = root
      .closest("[data-agent-list-column]")
      ?.querySelector<HTMLElement>('[data-testid="agent-switcher"]');
    if (row && scroll.contains(row)) {
      scroll.scrollTop = anchor.scrollTop;
      scroll.scrollTop +=
        row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
    }
    // Route focus and scroll can still reset on the first painted frame.
    // Wait for the new pane to settle and leave any fresh keyboard input alone.
    const restore = () => {
      // A cancelled layout pass must not consume the later return.
      if (!state.take(scope, anchor)) return;
      const target = row?.isConnected ? row : fallback;
      if (!target?.isConnected || target.closest('[hidden],[inert],[aria-hidden="true"]')) return;
      if (
        document.activeElement !== document.body &&
        document.activeElement?.closest('button,a,input,textarea,[role="dialog"]')
      )
        return;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", behavior: "instant" });
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(restore);
    });
    return () => cancelAnimationFrame(frame);
  }, [client, scope, waiting, unavailable]);
  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (
      !scope ||
      unavailable ||
      window.matchMedia("(min-width: 768px)").matches ||
      event.button !== 0 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey
    )
      return;
    const row = event.target instanceof Element ? event.target.closest("a[href]") : null;
    const scroll = scroller.current;
    if (!(row instanceof HTMLAnchorElement) || !scroll || row.target === "_blank") return;
    const chat = row.closest<HTMLElement>("[data-chat-id]")?.dataset.chatId;
    locationFor(client).remember(scope, {
      target: chat ? `chat:${chat}` : (row.dataset.testid ?? ""),
      scrollTop: scroll.scrollTop,
      offset: row.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
    });
  };
  return { ref, scroller, onClickCapture, returnTarget };
}
